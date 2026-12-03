import { randomBytes } from "node:crypto";
import { LoopError, parseInterval } from "./interval.js";
import {
  assertPromptSize,
  buildScheduledContent,
  type LoopMessageDetails,
  PROMPT_MAX_BYTES,
  previewPrompt,
} from "./prompt.js";

export const MAX_TASKS = 50;
export const TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const DISPATCH_CONFIRM_MS = 30_000;

export interface LoopClock {
  now(): number;
}

export interface LoopDispatch {
  isIdle(): boolean;
  hasPendingMessages(): boolean;
  sendScheduled(payload: { content: string; details: LoopMessageDetails }): void;
  /** Runs a loop's script before a fire; without it, script loops fire unconditionally. */
  runScript?(script: string, taskId: string): Promise<ScriptOutcome>;
}

/** `wake: false` skips this fire; otherwise `output` is appended to the fired prompt. */
export type ScriptOutcome = { wake: false } | { wake: true; output: string };

export interface LoopTask {
  id: string;
  prompt: string;
  interval: string;
  intervalMs: number;
  createdAt: number;
  expiresAt: number;
  nextFireAt: number | null;
  // Stable cadence reference; unlike nextFireAt, it is not changed by ticks.
  anchorAt?: number | null;
  pendingSince: number | null;
  stopped: boolean;
  script?: string;
  lastDispatch?: DispatchFact;
}

export type TaskDefinition = Pick<
  LoopTask,
  "id" | "prompt" | "interval" | "createdAt" | "expiresAt" | "stopped" | "anchorAt" | "script"
>;

export interface DispatchFact {
  status:
    | "checking"
    | "skipped"
    | "dispatched"
    | "started"
    | "settled"
    | "unconfirmed"
    | "unconfirmed_timeout";
  at: string;
}

export interface InFlight {
  taskId: string;
  started: boolean;
  dispatchedAt: number;
  /** The task's script is running; no model turn has been requested yet. */
  checking?: boolean;
}

export interface CreateInput {
  prompt: string;
  interval: string;
  fireImmediately?: boolean;
  script?: string;
}

/** Omitted fields stay unchanged; an empty `script` removes it. */
export interface UpdateInput {
  id: string;
  prompt?: string;
  interval?: string;
  script?: string;
}

export interface MutationOutcome<T> {
  value: T;
  warning?: string;
}

export interface CreateResult {
  id: string;
  interval: string;
  next_fire_at: string | null;
  expires_at: string | null;
  pending: boolean;
  updated: boolean;
  raised: boolean;
  stopped: boolean;
}

export interface SchedulerListItem {
  id: string;
  prompt_preview: string;
  interval: string;
  next_fire_at: string | null;
  expires_at: string | null;
  pending: boolean;
  running: boolean;
  checking: boolean;
  stopped: boolean;
  has_script: boolean;
  last_dispatch?: DispatchFact;
}

export interface SchedulerHost {
  clock: LoopClock;
  dispatch: LoopDispatch;
  onChange?: () => void;
  onMutation?: (definitions: TaskDefinition[]) => string | undefined;
  onWarning?: (message: string) => void;
}

export class SessionLoopScheduler {
  private tasks = new Map<string, LoopTask>();
  private inFlight: InFlight | null = null;
  private tickTimer: ReturnType<typeof setInterval> | null = null;
  private disposed = true;
  private drainTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly host: SchedulerHost) {}

  startSession(definitions: unknown[] = []): void {
    this.stopTimer();
    this.tasks.clear();
    this.inFlight = null;
    this.disposed = false;
    const now = this.host.clock.now();
    for (const definition of definitions.slice(0, MAX_TASKS)) {
      const task = this.restoreDefinition(definition, now);
      if (task && !this.tasks.has(task.id)) this.add(task);
    }
    this.notify();
  }

  dispose(): void {
    this.stopTimer();
    this.tasks.clear();
    this.inFlight = null;
    this.disposed = true;
    this.notify();
  }

  markStarted(): void {
    if (this.stale() || !this.inFlight || this.inFlight.checking) return;
    this.inFlight.started = true;
    this.recordDispatch(this.inFlight.taskId, "started");
    this.notify();
  }

  handleSettled(): void {
    if (this.stale()) return;
    const flight = this.inFlight;
    if (flight?.started) this.finishFlight(flight);
    else if (flight && !flight.checking) this.releaseUnstarted(flight);
    this.notify();
    if (this.drainTimer) clearTimeout(this.drainTimer);
    this.drainTimer = setTimeout(() => {
      this.drainTimer = null;
      if (this.stale()) return;
      this.drain();
      this.notify();
    }, 0);
  }

  tick(): void {
    if (this.stale()) return;
    const now = this.host.clock.now();
    if (
      this.inFlight &&
      !this.inFlight.started &&
      !this.inFlight.checking &&
      now - this.inFlight.dispatchedAt > DISPATCH_CONFIRM_MS
    ) {
      this.releaseUnstarted(this.inFlight, true);
    }
    this.drain();
    this.notify();
  }

  dispatchPending(): void {
    this.drain();
    this.notify();
  }

  create(input: CreateInput): MutationOutcome<CreateResult> {
    this.assertActive();
    this.assertPrompt(input.prompt);
    if (input.script != null) assertScriptSize(input.script);
    this.assertCapacity();
    const parsed = parseInterval(input.interval);
    const now = this.host.clock.now();
    const id = this.allocId();
    const fireImmediately = input.fireImmediately === true;
    const next = now + parsed.ms;
    const nextFireAt = next < now + TTL_MS ? next : null;
    const task: LoopTask = {
      id,
      prompt: input.prompt,
      interval: parsed.compact,
      intervalMs: parsed.ms,
      createdAt: now,
      expiresAt: now + TTL_MS,
      nextFireAt,
      anchorAt: nextFireAt,
      pendingSince: fireImmediately ? now : null,
      stopped: false,
      ...(input.script?.trim() ? { script: input.script } : {}),
    };
    this.add(task);
    const warning = this.mutated();
    return { value: this.toCreateResult(task, { updated: false, raised: parsed.raised }), warning };
  }

  update(input: UpdateInput): MutationOutcome<CreateResult> {
    this.assertActive();
    const task = this.tasks.get(input.id);
    if (!task) throw new LoopError("TASK_NOT_FOUND", `no scheduled loop with id ${input.id}`);
    if (input.prompt != null) this.assertPrompt(input.prompt);
    if (input.script != null) assertScriptSize(input.script);
    const parsed = input.interval != null ? parseInterval(input.interval) : undefined;
    if (input.prompt != null) task.prompt = input.prompt;
    if (input.script != null) task.script = input.script.trim() ? input.script : undefined;
    if (parsed) {
      if (parsed.ms !== task.intervalMs) task.anchorAt = task.nextFireAt;
      task.interval = parsed.compact;
      task.intervalMs = parsed.ms;
    }
    const warning = this.mutated();
    return {
      value: this.toCreateResult(task, { updated: true, raised: parsed?.raised ?? false }),
      warning,
    };
  }

  list(): SchedulerListItem[] {
    return [...this.tasks.values()]
      .sort((a, b) => {
        if (a.stopped !== b.stopped) return a.stopped ? 1 : -1;
        const an = a.nextFireAt ?? Number.POSITIVE_INFINITY;
        const bn = b.nextFireAt ?? Number.POSITIVE_INFINITY;
        if (an !== bn) return an - bn;
        return a.id.localeCompare(b.id);
      })
      .map((task) => this.toListItem(task));
  }

  stop(id: string): MutationOutcome<"stopped" | "stopped_current_running" | "not_found"> {
    const task = this.tasks.get(id);
    if (!task) return { value: "not_found" };
    task.stopped = true;
    task.pendingSince = null;
    const warning = this.mutated();
    return {
      value: this.inFlight?.taskId === id ? "stopped_current_running" : "stopped",
      warning,
    };
  }

  restart(id: string): MutationOutcome<CreateResult> {
    this.assertActive();
    const task = this.tasks.get(id);
    if (!task) throw new LoopError("TASK_NOT_FOUND", `no scheduled loop with id ${id}`);
    const now = this.host.clock.now();
    if (now >= task.expiresAt) throw new LoopError("TASK_EXPIRED", `loop ${id} has expired`);
    task.stopped = false;
    task.pendingSince = now;
    const next = now + task.intervalMs;
    task.nextFireAt = next >= task.expiresAt ? null : next;
    task.anchorAt = task.nextFireAt;
    const warning = this.mutated();
    this.dispatchPending();
    return { value: this.toCreateResult(task, { updated: true, raised: false }), warning };
  }

  delete(
    id: string,
  ): MutationOutcome<"deleted_before_dispatch" | "future_deleted_current_running" | "not_found"> {
    const task = this.tasks.get(id);
    if (!task) return { value: "not_found" };
    const running = this.inFlight?.taskId === id;
    this.remove(task);
    const warning = this.mutated();
    return {
      value: running ? "future_deleted_current_running" : "deleted_before_dispatch",
      warning,
    };
  }

  private markDue(now: number): void {
    const due = [...this.tasks.values()]
      .filter(
        (task) =>
          !task.stopped &&
          now < task.expiresAt &&
          task.nextFireAt != null &&
          task.nextFireAt <= now,
      )
      .sort(compareDue);
    for (const task of due) {
      task.nextFireAt = nextFireAfter(task.nextFireAt, task.intervalMs, now, task.expiresAt);
      if (task.pendingSince == null) task.pendingSince = now;
    }
    for (const task of [...this.tasks.values()]) {
      if (now < task.expiresAt) continue;
      task.pendingSince = null;
      task.nextFireAt = null;
      if (this.inFlight?.taskId !== task.id) this.remove(task);
    }
  }

  private drain(): void {
    if (this.stale()) return;
    this.markDue(this.host.clock.now());
    if (this.inFlight) return;
    const pending = [...this.tasks.values()]
      .filter((task) => !task.stopped && task.pendingSince != null)
      .sort((a, b) => {
        const dt = (a.pendingSince ?? 0) - (b.pendingSince ?? 0);
        return dt !== 0 ? dt : a.id.localeCompare(b.id);
      });
    const next = pending[0];
    if (next) this.tryDispatch(next);
  }

  private tryDispatch(task: LoopTask): boolean {
    if (task.stopped || this.host.clock.now() >= task.expiresAt) return false;
    if (this.stale() || this.inFlight) {
      task.pendingSince ??= this.host.clock.now();
      return false;
    }
    if (!this.canDispatchNow()) {
      task.pendingSince ??= this.host.clock.now();
      return false;
    }
    const now = this.host.clock.now();
    if (now >= task.expiresAt) return false;
    task.pendingSince = null;
    const runScript = this.host.dispatch.runScript;
    if (task.script && runScript) {
      const flight: InFlight = {
        taskId: task.id,
        started: false,
        dispatchedAt: now,
        checking: true,
      };
      this.inFlight = flight;
      this.recordDispatch(task.id, "checking");
      void this.check(flight, runScript(task.script, task.id));
      return true;
    }
    this.send(task);
    return true;
  }

  private send(task: LoopTask, scriptOutput?: string): void {
    this.inFlight = { taskId: task.id, started: false, dispatchedAt: this.host.clock.now() };
    this.recordDispatch(task.id, "dispatched");
    this.host.dispatch.sendScheduled({
      content: buildScheduledContent(task.prompt, task.id, task.interval, scriptOutput),
      details: { taskId: task.id, prompt: task.prompt },
    });
  }

  private async check(flight: InFlight, run: Promise<ScriptOutcome>): Promise<void> {
    let outcome: ScriptOutcome;
    try {
      outcome = await run;
    } catch (error) {
      outcome = { wake: true, output: `Script error:\n${String(error)}` };
    }
    if (this.stale() || this.inFlight !== flight) return;
    this.inFlight = null;
    const task = this.tasks.get(flight.taskId);
    const now = this.host.clock.now();
    if (task && now >= task.expiresAt) this.remove(task);
    else if (task && !task.stopped) {
      if (!outcome.wake) this.recordDispatch(task.id, "skipped");
      // ponytail: a turn that started while the script ran re-queues the fire, so the script runs again once idle.
      else if (!this.canDispatchNow()) task.pendingSince ??= now;
      else this.send(task, outcome.output);
    }
    if (!this.inFlight) this.drain();
    this.notify();
  }

  private canDispatchNow(): boolean {
    if (this.stale() || this.inFlight) return false;
    try {
      return this.host.dispatch.isIdle() && !this.host.dispatch.hasPendingMessages();
    } catch {
      return false;
    }
  }

  private finishFlight(flight: InFlight): void {
    const task = this.tasks.get(flight.taskId);
    this.recordDispatch(flight.taskId, "settled");
    this.inFlight = null;
    if (task && this.host.clock.now() >= task.expiresAt) this.remove(task);
    if (this.tasks.size === 0) this.stopTimer();
  }

  private releaseUnstarted(flight: InFlight, timedOut = false): void {
    this.recordDispatch(flight.taskId, timedOut ? "unconfirmed_timeout" : "unconfirmed");
    const reason = timedOut ? "start confirmation timed out" : "dispatch was not confirmed started";
    this.host.onWarning?.(
      `Loop ${flight.taskId}: ${reason}; no retry was queued. Already dispatched work was not cancelled.`,
    );
    const task = this.tasks.get(flight.taskId);
    this.inFlight = null;
    if (task) task.pendingSince = null;
    if (this.tasks.size === 0) this.stopTimer();
  }

  definitions(): TaskDefinition[] {
    return [...this.tasks.values()].map(
      ({ id, prompt, interval, createdAt, expiresAt, stopped, anchorAt, script }) => ({
        id,
        prompt,
        interval,
        createdAt,
        expiresAt,
        stopped,
        anchorAt,
        ...(script ? { script } : {}),
      }),
    );
  }

  private restoreDefinition(value: unknown, now: number): LoopTask | null {
    if (!value || typeof value !== "object") return null;
    const task = value as TaskDefinition;
    if (
      typeof task.id !== "string" ||
      !/^[a-f0-9]{8}$/.test(task.id) ||
      typeof task.prompt !== "string" ||
      typeof task.interval !== "string" ||
      typeof task.stopped !== "boolean" ||
      !Number.isSafeInteger(task.createdAt) ||
      !Number.isSafeInteger(task.expiresAt) ||
      task.createdAt < 0 ||
      task.expiresAt <= task.createdAt ||
      task.expiresAt - task.createdAt > TTL_MS ||
      task.expiresAt <= now ||
      task.expiresAt > 8.64e15 ||
      (task.anchorAt != null &&
        (!Number.isSafeInteger(task.anchorAt) ||
          task.anchorAt < 0 ||
          task.anchorAt >= task.expiresAt)) ||
      (task.script !== undefined && typeof task.script !== "string")
    )
      return null;
    try {
      this.assertPrompt(task.prompt);
      const parsed = parseInterval(task.interval);
      const first = task.createdAt + parsed.ms;
      const anchorAt =
        task.anchorAt === undefined ? (first < task.expiresAt ? first : null) : task.anchorAt;
      return {
        id: task.id,
        prompt: task.prompt,
        interval: parsed.compact,
        createdAt: task.createdAt,
        expiresAt: task.expiresAt,
        stopped: task.stopped,
        intervalMs: parsed.ms,
        pendingSince: null,
        anchorAt,
        nextFireAt: nextFireAfter(anchorAt, parsed.ms, now, task.expiresAt),
        ...(task.script?.trim() ? { script: task.script } : {}),
      };
    } catch {
      return null;
    }
  }

  private recordDispatch(id: string, status: DispatchFact["status"]): void {
    const task = this.tasks.get(id);
    if (task) task.lastDispatch = { status, at: new Date(this.host.clock.now()).toISOString() };
  }

  private mutated(): string | undefined {
    const warning = this.host.onMutation?.(this.definitions());
    this.notify();
    return warning;
  }

  private notify(): void {
    this.host.onChange?.();
  }

  private add(task: LoopTask): void {
    this.tasks.set(task.id, task);
    this.ensureTimer();
  }

  private remove(task: LoopTask): void {
    this.tasks.delete(task.id);
    if (this.tasks.size === 0 && !this.inFlight) this.stopTimer();
  }

  private ensureTimer(): void {
    if (this.tickTimer || this.disposed) return;
    this.tickTimer = setInterval(() => this.tick(), 1000);
  }

  private stopTimer(): void {
    if (this.drainTimer) clearTimeout(this.drainTimer);
    this.drainTimer = null;
    if (!this.tickTimer) return;
    clearInterval(this.tickTimer);
    this.tickTimer = null;
  }

  private stale(): boolean {
    return this.disposed;
  }

  private assertActive(): void {
    if (this.disposed) throw new LoopError("TASK_NOT_FOUND", "session is not active");
  }

  private assertCapacity(): void {
    if (this.tasks.size >= MAX_TASKS) {
      throw new LoopError("LOOP_LIMIT_REACHED", "current session already has 50 active loops");
    }
  }

  private assertPrompt(prompt: string): void {
    if (!prompt.trim()) throw new LoopError("EMPTY_PROMPT", "prompt is empty");
    assertPromptSize(prompt);
  }

  private allocId(): string {
    for (let i = 0; i < 8; i += 1) {
      const id = toHex(randomBytes(4));
      if (!this.tasks.has(id)) return id;
    }
    throw new LoopError("LOOP_LIMIT_REACHED", "could not allocate task id");
  }

  private toCreateResult(
    task: LoopTask,
    flags: { updated: boolean; raised: boolean },
  ): CreateResult {
    return {
      id: task.id,
      interval: task.interval,
      next_fire_at: task.stopped ? null : iso(task.nextFireAt),
      expires_at: iso(task.expiresAt),
      stopped: task.stopped,
      pending: !task.stopped && task.pendingSince != null && this.inFlight?.taskId !== task.id,
      updated: flags.updated,
      raised: flags.raised,
    };
  }

  private toListItem(task: LoopTask): SchedulerListItem {
    return {
      id: task.id,
      prompt_preview: previewPrompt(task.prompt),
      interval: task.interval,
      next_fire_at: iso(task.nextFireAt),
      expires_at: iso(task.expiresAt),
      pending:
        !task.stopped &&
        (task.pendingSince != null ||
          (this.inFlight?.taskId === task.id && !this.inFlight.started && !this.inFlight.checking)),
      running: this.inFlight?.taskId === task.id && this.inFlight.started,
      checking: this.inFlight?.taskId === task.id && this.inFlight.checking === true,
      stopped: task.stopped,
      has_script: task.script != null,
      ...(task.lastDispatch ? { last_dispatch: task.lastDispatch } : {}),
    };
  }
}

function nextFireAfter(
  anchorAt: number | null,
  intervalMs: number,
  now: number,
  expiresAt: number,
): number | null {
  if (anchorAt == null) return null;
  const next =
    anchorAt > now
      ? anchorAt
      : anchorAt + (Math.floor((now - anchorAt) / intervalMs) + 1) * intervalMs;
  return next < expiresAt ? next : null;
}

function compareDue(a: LoopTask, b: LoopTask): number {
  const dt = (a.nextFireAt ?? 0) - (b.nextFireAt ?? 0);
  if (dt !== 0) return dt;
  const created = a.createdAt - b.createdAt;
  if (created !== 0) return created;
  return a.id.localeCompare(b.id);
}

function assertScriptSize(script: string): void {
  if (Buffer.byteLength(script, "utf8") > PROMPT_MAX_BYTES) {
    throw new LoopError("SCRIPT_TOO_LARGE", "script exceeds 25,000 bytes");
  }
}

function iso(ms: number | null): string | null {
  return ms == null ? null : new Date(ms).toISOString();
}

function toHex(bytes: Uint8Array): string {
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}
