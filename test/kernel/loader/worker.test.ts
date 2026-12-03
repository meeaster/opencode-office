import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { OfficeError } from "../../../src/office.ts";
import { evaluator, spawnWorker, workerStatus } from "../../../src/loader/worker.ts";
import { toolPath } from "../../../src/tool.ts";
import { failureOf, run } from "../../support/effect.ts";

// Bun's test runner never reports the first spawn of a process with an extra pipe as started, so
// the worker runs in a Bun process of its own, as it does in office.
test("a worker gets the caller's environment with its own over it, and leaves its result pipe for the caller to read while it runs", async () => {
  const root = new URL("../../../", import.meta.url).pathname;
  const program = `
    import * as BunServices from "@effect/platform-bun/BunServices";
    import { Effect, Stream } from "effect";
    import { spawnWorker, workerStatus } from ${JSON.stringify(join(root, "src/loader/worker.ts"))};
    const ran = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const child = yield* spawnWorker(["/bin/sh", "-c", 'printf "%s for %s\\n" "$LABEL" "$USER_LABEL" >&4; exit 23'], { LABEL: "in the worker" }, true);

      return yield* Effect.all([Stream.mkString(Stream.decodeText(child.getOutputFd(4))), workerStatus(child)], { concurrency: 2 });
    })).pipe(Effect.provide(BunServices.layer)));
    console.log(JSON.stringify(ran));
  `;
  const parent = Bun.spawn([process.execPath, "--no-install", "-e", program], { cwd: root, env: { ...process.env, USER_LABEL: "the caller" }, stdout: "pipe", stderr: "inherit" });

  expect(await parent.exited).toBe(0);
  expect(JSON.parse(await new Response(parent.stdout).text())).toEqual(["in the worker for the caller\n", 23]);
});

test("from source a worker runs the checkout's CLI, or the absolute OFFICE_EVALUATOR executable, which must exist", async () => {
  const saved = process.env.OFFICE_EVALUATOR;
  const missing = join(tmpdir(), "office-evaluator-missing");

  try {
    delete process.env.OFFICE_EVALUATOR;
    expect(await run(evaluator)).toEqual({ command: [process.execPath, "--no-install", toolPath("src/cli.ts")], compiled: false });
    process.env.OFFICE_EVALUATOR = "/bin/sh";
    expect(await run(evaluator)).toEqual({ command: ["/bin/sh"], compiled: true });
    process.env.OFFICE_EVALUATOR = "office";
    expect(await failureOf(evaluator)).toEqual(new OfficeError({ message: 'OFFICE_EVALUATOR is "office", not an absolute path' }));
    process.env.OFFICE_EVALUATOR = missing;
    expect(await failureOf(evaluator)).toEqual(new OfficeError({ message: `OFFICE_EVALUATOR is ${missing}, which doesn't exist` }));
  } finally {
    if (saved === undefined) {
      delete process.env.OFFICE_EVALUATOR;
    } else {
      process.env.OFFICE_EVALUATOR = saved;
    }
  }
});

const signalledStatus = (signal: string) => run(Effect.scoped(Effect.flatMap(spawnWorker(["/bin/sh", "-c", `kill -${signal} $$`], undefined), workerStatus)));

test("a worker ended by a signal reads as 128 and the signal, as a shell reports it", async () => {
  expect([await signalledStatus("INT"), await signalledStatus("HUP")]).toEqual([130, 129]);
});

test("worker transport forwards SIGINT and removes its handlers when its scope closes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "office-worker-signal-"));
  const ready = join(dir, "ready");
  const root = new URL("../../../", import.meta.url).pathname;

  const program = `
    import * as BunServices from "@effect/platform-bun/BunServices";
    import { Effect } from "effect";
    import { spawnWorker, workerStatus } from ${JSON.stringify(join(root, "src/loader/worker.ts"))};
    const listeners = () => ["SIGINT", "SIGTERM", "SIGHUP"].reduce((sum, signal) => sum + process.listenerCount(signal), 0);
    const before = listeners();
    const status = await Effect.runPromise(Effect.scoped(Effect.flatMap(spawnWorker([process.execPath, "-e", ${JSON.stringify(`
      import { writeFileSync } from "node:fs";
      process.once("SIGINT", () => process.exit(37));
      writeFileSync(${JSON.stringify(ready)}, "");
      setTimeout(() => process.exit(99), 4000);
    `)}], undefined), workerStatus)).pipe(Effect.provide(BunServices.layer)));
    console.log("worker status", status);
    console.log("extra signal handlers", listeners() - before);
  `;

  const parent = Bun.spawn([process.execPath, "--no-install", "-e", program], { cwd: root, stdout: "pipe", stderr: "inherit" });

  try {
    for (let attempt = 0; attempt < 150 && !existsSync(ready); attempt++) {
      await Bun.sleep(20);
    }

    expect(existsSync(ready)).toBe(true);
    parent.kill("SIGINT");
    expect(await parent.exited).toBe(0);
    expect(await new Response(parent.stdout).text()).toBe("worker status 37\nextra signal handlers 0\n");
  } finally {
    if (parent.exitCode === null) {
      parent.kill();
    }
    rmSync(dir, { recursive: true, force: true });
  }
});
