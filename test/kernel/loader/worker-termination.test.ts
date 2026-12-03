// A signal to the first process while package code runs in a worker (a reader running a package
// command or packages' down, the admission evaluator running packages' sync) leaves nothing that
// package code started running: the first process forwards it and the worker stops its scopes.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { publishPackages } from "../../../src/loader/publication/publish.ts";
import { run } from "../../support/effect.ts";
import { alive, hangingCommand } from "../../support/hanging.ts";
import { readOffice } from "../../support/office.ts";
import { definitionText, writePackage } from "../../support/test-package.ts";

const root = new URL("../../../", import.meta.url).pathname;
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "office-worker-termination-"));
  writeFileSync(join(dir, "office.yaml"), "name: test\nopencode: { mode: host, url: http://127.0.0.1:49374 }\npackages:\n  - name: holder\n");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** A package function's body that runs `script` in its scope until it exits. */
const holding = (script: string) => `Effect.scoped(Effect.gen(function* () {
  const child = yield* ChildProcess.make(${JSON.stringify(script)}, [], { stdin: "ignore" });
  yield* child.exitCode;
}))`;

/** Runs `step`, source text of an Effect over `office`, in a first process of its own, printing what it returned. */
function firstProcess(step: string) {
  const program = `
    import * as BunServices from "@effect/platform-bun/BunServices";
    import { Effect } from "effect";
    import { currentOffice } from "./src/office.ts";
    import { runReader } from "./src/loader/installed/reader.ts";
    import { publishPackages } from "./src/loader/publication/publish.ts";
    const step = Effect.flatMap(currentOffice({ office: ${JSON.stringify(dir)} }), office => ${step});
    console.log(JSON.stringify(await Effect.runPromise(step.pipe(Effect.provide(BunServices.layer)))));
  `;

  return Bun.spawn([process.execPath, "--no-install", "-e", program], { cwd: root, stdin: "ignore", stdout: "pipe", stderr: "inherit" });
}

/** Signals the first process once the package's child runs; what it printed, once the child is gone. */
async function terminated(helper: ReturnType<typeof hangingCommand>, step: string, signal: NodeJS.Signals) {
  const first = firstProcess(step);

  try {
    const [script, sleeper] = await helper.started;

    expect([alive(script), alive(sleeper)]).toEqual([true, true]);
    first.kill(signal);
    expect(await first.exited).toBe(0);
    const printed = await new Response(first.stdout).text();

    expect(await helper.exitedWithin(1000)).toBe(true);
    expect([alive(script), alive(sleeper)]).toEqual([false, false]);

    return printed;
  } finally {
    first.kill("SIGKILL");
    await helper.cleanup();
  }
}

const publish = async (body: string) => {
  writePackage(join(dir, "packages/holder/office.ts"), definitionText(body));
  expect((await run(publishPackages(await readOffice(dir), false))).published).toBe(true);
};

for (const [signal, status] of [["SIGTERM", 143], ["SIGINT", 130], ["SIGHUP", 129]] as const) {
  test(`${signal} to the first process while a package command runs in its reader stops what the command started`, async () => {
    const helper = hangingCommand(dir);

    await publish(`{ commands: { hold: { summary: "Holds", run: () => ${holding(helper.script)} } } }`);
    expect(await terminated(helper, `runReader(office.dir, ["hold"])`, signal)).toBe(`${status}\n`);
  });
}

test("SIGTERM to the first process while packages' down runs in its reader stops what down started", async () => {
  const helper = hangingCommand(dir);

  await publish(`{ down: () => ${holding(helper.script)} }`);
  expect(await terminated(helper, `runReader(office.dir, ["--shutdown", office.dir])`, "SIGTERM")).toBe("143\n");
});

test("SIGTERM to the first process while a package's sync runs in the admission evaluator stops what sync started", async () => {
  const helper = hangingCommand(dir);

  writePackage(join(dir, "packages/holder/office.ts"), definitionText(`{ sync: () => ${holding(helper.script)} }`));
  expect(JSON.parse(await terminated(helper, "publishPackages(office, false)", "SIGTERM"))).toEqual({ published: false, lines: [{ failure: "FAILED package evaluator exited 143; run office sync again" }] });
});
