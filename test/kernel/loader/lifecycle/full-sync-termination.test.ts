// A sync that is terminated while packages' full-sync work runs in its reader leaves nothing of
// that work running: the reader stops what package code started before it exits.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { installedSelection } from "../../../../src/loader/installed/paths.ts";
import { publishPackages } from "../../../../src/loader/publication/publish.ts";
import { run } from "../../../support/effect.ts";
import { alive, hangingCommand } from "../../../support/hanging.ts";
import { readOffice } from "../../../support/office.ts";
import { definitionText, writePackage } from "../../../support/test-package.ts";

const root = new URL("../../../../", import.meta.url).pathname;
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "office-full-sync-termination-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

for (const [signal, status] of [["SIGTERM", 143], ["SIGINT", 130]] as const) {
  test(`${signal} to a sync whose reader runs full-sync work stops what that work started`, async () => {
    const helper = hangingCommand(dir);

    writeFileSync(join(dir, "office.yaml"), "name: test\nopencode: { mode: host, url: http://127.0.0.1:49374 }\npackages:\n  - name: holder\n");
    writePackage(join(dir, "packages/holder/office.ts"), definitionText(`{
    fullSync: () => Effect.succeed([{ item: "hold", run: () => Effect.scoped(Effect.gen(function* () {
      const child = yield* ChildProcess.make(${JSON.stringify(helper.script)}, [], { stdin: "ignore" });
      yield* child.exitCode;
      return { ok: true };
    })) }]),
  }`));
    expect((await run(publishPackages(await readOffice(dir), false))).published).toBe(true);
    const applied = await run(installedSelection(dir));

    // The first process: sync's step that starts the reader and waits for it.
    const program = `
    import * as BunServices from "@effect/platform-bun/BunServices";
    import { Effect } from "effect";
    import { currentOffice } from "./src/office.ts";
    import { fullSyncStep } from "./src/loader/lifecycle/full-sync.ts";
    import { silentStage } from "./src/report/index.ts";
    const step = Effect.flatMap(currentOffice({ office: ${JSON.stringify(dir)} }), office => fullSyncStep(office, { selection: ${JSON.stringify(applied)}, fullSync: true }, silentStage, 0));
    const lines = await Effect.runPromise(step.pipe(Effect.provide(BunServices.layer)));
    console.log(JSON.stringify(lines));
  `;
    const first = Bun.spawn([process.execPath, "--no-install", "-e", program], { cwd: root, stdin: "ignore", stdout: "pipe", stderr: "inherit" });

    try {
      const [script, sleeper] = await helper.started;

      expect([alive(script), alive(sleeper)]).toEqual([true, true]);
      first.kill(signal);
      expect(await first.exited).toBe(0);
      expect(await new Response(first.stdout).text()).toContain(`packages' full-sync work stopped (exit ${status})`);
      expect(await helper.exitedWithin(3000)).toBe(true);
      expect([alive(script), alive(sleeper)]).toEqual([false, false]);
    } finally {
      first.kill("SIGKILL");
      await helper.cleanup();
    }
  });
}
