import {
  createCodemodeExtension,
  type ExtensionAPI,
  type ExtensionContext,
  type ExtensionToolContext,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { ScriptOutcome } from "./session-scheduler.js";

/** Hard cap per script run; a script's own `timeout_ms` can only shorten it. */
export const SCRIPT_TIMEOUT_MS = 5 * 60_000;

const OPTIONS_LINE = /^\s*\/\/\s*@options:/;

/**
 * Wraps the loop script so a returned `undefined`, `null` or `false` produces no output. Keeps a
 * leading `// @options:` line first, where codemode requires it.
 */
export function wrapScript(script: string): string {
  const lines = script.split("\n");
  const options = OPTIONS_LINE.test(lines[0] ?? "") ? `${lines.shift()}\n` : "";
  return `${options}return ((value) => (value === null || value === false ? undefined : value))(await (async () => {\n${lines.join("\n")}\n})());`;
}

type CodemodeResult = { content: { type: string; text?: string }[]; isError?: boolean };

/** No output after the result header means the script chose not to wake the model. */
export function toScriptOutcome(result: CodemodeResult): ScriptOutcome {
  const [, ...output] = result.content;
  if (!result.isError && output.length === 0) return { wake: false };
  const text = result.content
    .map((item) => (item.type === "text" ? item.text : `[${item.type} omitted]`))
    .join("")
    .trim();
  return { wake: true, output: text };
}

export type ScriptRunner = (
  script: string,
  taskId: string,
  ctx: ExtensionContext,
  signal: AbortSignal,
) => Promise<ScriptOutcome>;

/**
 * Runs loop scripts with Pi's own codemode tool, outside a model turn. The script gets `models`
 * and `store`/`load` like any codemode script but no tools: outside a turn there is no
 * `executeTool()` that applies Pi's tool hooks and permission checks.
 */
export function createScriptRunner(
  pi: Pick<ExtensionAPI, "appendEntry" | "getAllTools">,
  cachedToolCtx: () => ExtensionToolContext | undefined = () => undefined,
): ScriptRunner {
  let codemode: ToolDefinition | undefined;
  return async (script, taskId, ctx, signal) => {
    if (!codemode) {
      createCodemodeExtension({ models: true })({
        registerTool: (definition: ToolDefinition) => {
          codemode = definition;
        },
        appendEntry: (customType: string, data: unknown) => pi.appendEntry(customType, data),
        getAllTools: () => pi.getAllTools(),
        getSettings: () => ({}),
      } as unknown as ExtensionAPI);
      if (!codemode) throw new Error("Pi's codemode tool is unavailable");
    }
    // spike: `codemode` is `model-only`, so ctx.executeTool("codemode") always answers "Tool codemode
    // not found". Instead run our own codemode instance and lend it the tools and executeTool() of
    // the latest pi-loop tool call's context; nested calls then go through Pi's tool pipeline.
    const cached = cachedToolCtx();
    const toolCtx = cached
      ? Object.assign(Object.create(ctx), {
          tools: cached.tools,
          executeTool: cached.executeTool,
        })
      : Object.assign(Object.create(ctx), {
          tools: [],
          executeTool: () => Promise.reject(new Error("Loop scripts cannot call tools")),
        });
    const result = await codemode.execute(
      `pi-loop-${taskId}-${Date.now()}`,
      { code: wrapScript(script) },
      AbortSignal.any([signal, AbortSignal.timeout(SCRIPT_TIMEOUT_MS)]),
      undefined,
      toolCtx,
    );
    return toScriptOutcome(result as CodemodeResult);
  };
}
