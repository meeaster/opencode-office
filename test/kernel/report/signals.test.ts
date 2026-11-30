// A worker runs its dispatch under untilSignal, and a report inside it runs under its own: the
// innermost open one answers a signal, so the report says once that it was interrupted.
import { expect, test } from "bun:test";

import { toolPath } from "../../../src/tool.ts";

/** A process running `body`, source text of an Effect, nested in an outer untilSignal; how it ended once SIGTERM reached it after it printed "ready". */
async function signalled(body: string) {
  const script = `
    import { Console, Effect, Runtime } from "effect";
    import { untilSignal } from "./src/report/signals.ts";
    const ready = Effect.sync(() => console.log("ready")).pipe(Effect.andThen(Effect.never));
    const runMain = Runtime.makeRunMain(({ fiber, teardown }) => {
      fiber.addObserver(exit => teardown(exit, code => {
        if (code !== 0) process.exit(code);
      }));
    });
    runMain(Effect.scoped(untilSignal(${body}, Console.error("outer interrupted"))));
  `;

  const child = Bun.spawn([process.execPath, "--no-install", "-e", script], { cwd: toolPath(""), stdout: "pipe", stderr: "pipe" });
  const reader = child.stdout.getReader();

  expect(new TextDecoder().decode((await reader.read()).value)).toBe("ready\n");
  child.kill("SIGTERM");
  await child.exited;

  return { signalCode: child.signalCode, said: await new Response(child.stderr).text() };
}

test("the inner untilSignal answers while it is open", async () => {
  expect(await signalled(`Effect.scoped(untilSignal(ready, Console.error("inner interrupted")))`)).toEqual({ signalCode: "SIGTERM", said: "inner interrupted\n" });
});

test("the outer untilSignal answers once the inner one has closed", async () => {
  expect(await signalled(`Effect.andThen(Effect.scoped(untilSignal(Effect.void, Console.error("inner interrupted"))), ready)`)).toEqual({ signalCode: "SIGTERM", said: "outer interrupted\n" });
});
