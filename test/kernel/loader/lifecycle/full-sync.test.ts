import { expect, test } from "bun:test";
import { Effect, FileSystem } from "effect";
import { existsSync, rmSync } from "node:fs";
import { readSynced } from "../../../../sdk/inspection.ts";
import { checkApplication } from "../../../../src/commands/check/project.ts";
import { cliLayer } from "../../../../src/lib/services.ts";
import { expectOfficeError, failureOf, run } from "../../../support/effect.ts";
import { project } from "../publication/project.fixture.ts";

const mark = `fullSync: ({ office }) => Effect.sync(() => {
  appendFileSync(office.dir + "/called", "full");
  return [];
})`;

test("an owner edit after admission prevents full-sync work and leaves the prior application current", async () => {
  using p = project();
  p.demo(mark);
  const desired = await run(p.candidate);
  await run(p.publish(desired));
  const first = await run(p.current);
  p.write("office.ts", 'throw new Error("changed");');
  expectOfficeError(await failureOf(p.publish(desired, false)), "superseded");
  expect(existsSync(p.path("called"))).toBe(false);
  expect((await run(p.current)).token).toBe(first.token);
});

test("another publication under identical pins supersedes staged full-sync work", async () => {
  using p = project();
  p.demo(mark);
  const desired = await run(p.candidate);
  await run(p.publish(desired));
  const first = await run(p.current);
  const error = await failureOf(Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const makeTempDirectoryScoped: FileSystem.FileSystem["makeTempDirectoryScoped"] = options =>
      fs.makeTempDirectoryScoped(options).pipe(Effect.tap(() => p.publish(desired).pipe(Effect.provide(cliLayer), Effect.orDie)));
    return yield* p.publish(desired, false).pipe(Effect.provideService(FileSystem.FileSystem, { ...fs, makeTempDirectoryScoped }));
  }));
  expectOfficeError(error, "superseded");
  expect(existsSync(p.path("called"))).toBe(false);
  expect((await run(p.current)).token).not.toBe(first.token);
});

test("a failed full-only item leaves the package application complete, runs independent work and reports failure until repaired", async () => {
  using p = project();
  p.demo(`fullSync: ({ office }) => Effect.succeed([
    { item: "fetch", run: () => Effect.succeed(existsSync(office.dir + "/offline") ? { ok: false, reason: "offline" } : { ok: true }) },
    { item: "index", run: output => Effect.sync(() => { output("done"); return { ok: true }; }) },
  ])`);
  const desired = await run(p.candidate);
  p.write("offline", "");
  const lines = await run(p.publish(desired, false));
  expect(lines).toContainEqual({ failure: "FAILED package demo: fetch: offline" });
  expect(lines).toContain("package demo: index: done");
  expect(await run(readSynced(p.root))).toMatchObject({ phase: "complete", fullSync: "failed" });
  expectOfficeError(await failureOf(p.isolated(checkApplication(desired))), "last sync did not complete");
  rmSync(p.path("offline"));
  await run(p.publish(desired, false));
  expect(await run(readSynced(p.root))).toMatchObject({ phase: "complete", fullSync: "complete" });
  await run(p.isolated(checkApplication(desired)));
});
