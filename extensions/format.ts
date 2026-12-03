import type { SchedulerListItem } from "./scheduler.js";

export const WIDGET_ID = "pi-loop";

export function isLoopListQuery(args: string): boolean {
  const first = args.trim().split(/\s+/)[0]?.toLowerCase();
  return first === "list" || first === "ls";
}

export function formatDue(nextFireAt: string | null, now: number): string {
  if (nextFireAt == null) return "done";
  const ms = Date.parse(nextFireAt) - now;
  if (!Number.isFinite(ms) || ms <= 0) return "due";
  const sec = Math.ceil(ms / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.ceil(sec / 60);
  if (min < 60) return `${min}m`;
  return `${Math.floor(min / 60)}h ${min % 60}m`;
}

export function formatLoopState(item: SchedulerListItem, now: number): string {
  if (item.running) return "running";
  if (item.checking) return "checking";
  if (item.stopped) return "stopped";
  if (item.pending) return "waiting";
  return `next ${formatDue(item.next_fire_at, now)}`;
}

export function formatLoopLine(item: SchedulerListItem, now: number): string {
  const parts = [`[loop] ${formatLoopState(item, now)}`];
  if (item.has_script)
    parts.push(item.last_dispatch?.status === "skipped" ? "script skipped" : "script");
  const preview = item.prompt_preview.trim();
  if (preview) parts.push(preview);
  return parts.join(" · ");
}

export function formatWidgetLines(items: SchedulerListItem[], now: number): string[] {
  const first = items.find((item) => !item.stopped) ?? items[0];
  if (!first) return [];
  const extra = items.length > 1 ? ` · +${items.length - 1}` : "";
  return [`${formatLoopLine(first, now)}${extra}`];
}

export function formatLoopList(items: SchedulerListItem[], now: number): string {
  if (items.length === 0) return "No session loops.";
  return items.map((item) => formatLoopLine(item, now)).join("\n");
}
