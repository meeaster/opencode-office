import { afterAll, expect } from "bun:test";
import { join } from "node:path";
import { alive, hangingCommand } from "../../../support/hanging.ts";
import { pinnedMise } from "../../../support/test-package.ts";
import { standardProgram, typedProject } from "../../../support/typed-project.ts";

const project = await typedProject();
afterAll(() => project[Symbol.dispose]());
pinnedMise(project.bin);

export async function interrupt(phase: "command" | "sync" | "down" | "fullSync", signal: "SIGTERM" | "SIGINT" | "SIGHUP") {
  const { dir, env, exe, root, write } = project;
  const name = phase + signal;
  write("office.ts", standardProgram('import { Holder } from "@fixture/local";', "yield* Holder();"));
  write("packages/local/index.ts", `
    import { Effect } from "effect";
    import { ChildProcess } from "effect/process";
    import { Package } from "@office/core/sdk";
    const hold = () => Effect.scoped(Effect.gen(function* () {
      const child = yield* ChildProcess.make(${JSON.stringify(join(root, name + ".sh"))}, [], { stdin: "ignore" });
      yield* child.exitCode;
    }));
    export const Holder = Package.declare(import.meta.url, { id: "holder", description: "Hold a child" }, Package.define({
      commands: { hold: { summary: "Holds", run: hold } },
      down: hold,
      fullSync: () => Effect.succeed([{ item: "hold", run: () => Effect.as(hold(), { ok: true }) }]),
      ${phase === "sync" ? "sync: hold," : ""}
    }));
  `);
  if (phase === "down") {
    project.cli(0, "sync", "--packages");
    write("office.ts", 'throw new Error("shutdown evaluated the owner");');
  }
  const args = phase === "down" ? ["applied", "down"] : phase === "command" ? ["hold"] : phase === "sync" ? ["sync", "--packages"] : ["sync"];
  const helper = hangingCommand(root, { name });
  const first = Bun.spawn([exe, "--office", dir, ...args], { cwd: dir, env, stdin: "ignore", stdout: "ignore", stderr: "inherit" });
  try {
    const [script, sleeper] = await helper.started;
    expect([alive(script), alive(sleeper)]).toEqual([true, true]);
    first.kill(signal);
    expect(await first.exited).toBe({ SIGTERM: 143, SIGINT: 130, SIGHUP: 129 }[signal]);
    expect(await helper.exitedWithin(1000)).toBe(true);
    expect([alive(script), alive(sleeper)]).toEqual([false, false]);
  } finally {
    if (first.exitCode === null) {
      first.kill("SIGKILL");
    }
    await helper.cleanup();
  }
}
