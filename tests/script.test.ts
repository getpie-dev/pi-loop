import { describe, expect, it } from "vitest";
import { createScriptRunner, toScriptOutcome, wrapScript } from "../extensions/script.ts";

function fakeContext(entries: unknown[] = []) {
  return {
    sessionManager: { getSessionId: () => "session", getBranch: () => entries },
    modelRegistry: {},
  } as never;
}

describe("loop script runner", () => {
  it("keeps the codemode options line first", () => {
    expect(wrapScript('// @options: {"timeout_ms": 5}\nreturn 1').split("\n")[0]).toBe(
      '// @options: {"timeout_ms": 5}',
    );
  });

  it("maps codemode results to skip or wake", () => {
    const header = { type: "text", text: "Script completed\nOutput:\n" };
    expect(toScriptOutcome({ content: [header] })).toEqual({ wake: false });
    expect(toScriptOutcome({ content: [header, { type: "text", text: "hi" }] })).toEqual({
      wake: true,
      output: "Script completed\nOutput:\nhi",
    });
  });

  it("runs scripts in Pi's codemode sandbox outside a turn", { timeout: 30_000 }, async () => {
    const appended: Array<{ customType: string; data: unknown }> = [];
    const run = createScriptRunner({
      appendEntry: (customType, data) => appended.push({ customType, data }),
      getAllTools: () => [],
    });
    const signal = new AbortController().signal;
    const exec = (script: string) => run(script, "abcd1234", fakeContext(), signal);

    for (const script of ["return false", "return null", "return undefined", "exit()", "1 + 1"]) {
      expect(await exec(script), script).toEqual({ wake: false });
    }
    const woke = await exec('return { status: "red" }');
    expect(woke.wake).toBe(true);
    expect(woke.wake && woke.output).toContain('"status":"red"');
    const printed = await exec('text("look"); return false');
    expect(printed.wake && printed.output).toContain("look");
    const failed = await exec('throw new Error("broken")');
    expect(failed.wake && failed.output).toContain("broken");
    const models = await exec("return typeof models.classify");
    expect(models.wake && models.output).toContain("function");
    const blocked = await exec("return await tools.bash({ command: 'ls' })");
    expect(blocked.wake).toBe(true);

    expect(await exec('store("seen", 3); return false')).toEqual({ wake: false });
    expect(appended).toEqual([
      { customType: "codemode-store", data: { set: { seen: 3 }, delete: [] } },
    ]);
    const loaded = await run(
      'return load("seen")',
      "abcd1234",
      fakeContext([{ type: "custom", customType: "codemode-store", data: appended[0]!.data }]),
      signal,
    );
    expect(loaded.wake && loaded.output).toContain("3");
  });
});
