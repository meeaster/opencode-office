import { expect, test } from "bun:test";
import { join } from "node:path";
import { Effect, FileSystem, Option, Queue } from "effect";
import { inspectionFingerprint, writeDesired, writeSynced } from "../../../src/inspection.ts";
import { run } from "../../../test/support/effect.ts";
import { handle } from "../desktop.ts";
import { watchPackages } from "../desktop/server/events.ts";
import { inventory } from "../desktop/server/inventory.ts";

test("a failed or stale plan never withdraws the synced selection or exposes private inputs", () => run(Effect.scoped(Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* fs.makeTempDirectoryScoped();
  yield* fs.makeDirectory(join(dir, ".office/packages/old"), { recursive: true });
  yield* fs.makeDirectory(join(dir, ".office/packages/demo/skills/review"), { recursive: true });
  yield* fs.writeFileString(join(dir, ".office/packages/demo/skills/review/SKILL.md"), "PRIVATE");
  // A folder named like an Executor app isn't evidence of one: the package's integrations say what it offers.
  yield* fs.makeDirectory(join(dir, ".office/packages/demo/executor-app"), { recursive: true });
  yield* fs.writeFileString(join(dir, ".office/packages/demo/executor-app/package.json"), "{}");
  yield* fs.writeFileString(join(dir, "office.ts"), 'throw new Error("PRIVATE")');
  yield* fs.makeDirectory(join(dir, "config"));
  const fingerprint = yield* inspectionFingerprint(dir);
  const demo = { id: "demo", collection: "@office/core", slot: "Standard.demo", origin: "git" as const, commit: "a".repeat(40), integrations: ["executor"], settings: { token: "PRIVATE" } };
  const jobs = [{ id: "office.daily", schedule: "@daily", calendar: "daily", override: false, script: "PRIVATE" }];
  yield* writeSynced(dir, {
    name: "studio", minimumReleaseAge: "3d", socketFirewall: true, phase: "complete", fullSync: "complete", warnings: 0,
    fingerprint, packages: [demo, { ...demo, id: "old" }], jobs,
  });
  yield* writeDesired(dir, {
    ok: true, fingerprint, jobs, packages: [{ ...demo, commit: "b".repeat(40) }, { id: "new", collection: "@me/new", origin: "workspace" }],
  });
  const rows = yield* inventory(dir);
  expect(rows.map(row => [row.name, row.status, row.notice])).toEqual([["demo", "Changed", ""], ["new", "Missing", ""], ["old", "Withdrawn", ""]]);
  expect(rows[0]).toMatchObject({ contributions: ["Skill · review"], integrations: ["executor"], selection: "Standard.demo" });
  expect(JSON.stringify(rows)).not.toContain("PRIVATE");
  yield* fs.writeFileString(join(dir, "config/helper.ts"), "throw new Error()");
  expect((yield* inventory(dir))[0].notice).toContain("Edited");
  const failure = { ok: false as const, phase: "import" as const, message: "PRIVATE" };
  yield* writeDesired(dir, failure);
  const failed = yield* inventory(dir);
  expect(failed.map(row => row.status)).toEqual(["Installed", "Installed"]);
  expect(failed[0].notice).toContain("Plan failed during import");
  for (const file of ["desired", "synced"]) {
    expect(yield* fs.readFileString(join(dir, `.office/runtime/${file}.json`))).not.toContain("PRIVATE");
  }
}))));

test("package watches follow projection replacements and helper edits", () => run(Effect.scoped(Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* fs.makeTempDirectoryScoped();
  yield* fs.makeDirectory(join(dir, "config/sub"), { recursive: true });
  yield* fs.makeDirectory(join(dir, ".office/runtime"), { recursive: true });
  const events = yield* Queue.unbounded<string>();
  yield* watchPackages(dir, key => { Queue.offerUnsafe(events, key ?? "ready"); }).pipe(Effect.forkScoped());
  expect(yield* Queue.take(events)).toBe("ready");
  yield* fs.writeFileString(join(dir, "config/sub/helper.ts"), "export {}");
  expect(yield* Queue.take(events)).toBe("packages");
  yield* Queue.takeAll(events);
  yield* writeDesired(dir, { ok: false, phase: "validation" });
  expect(yield* Queue.take(events)).toBe("packages");
}))));

test("declared auxiliary workspaces are fingerprinted and watched; undeclared ones are ignored", () => run(Effect.scoped(Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* fs.makeTempDirectoryScoped();
  yield* fs.writeFileString(join(dir, "pnpm-workspace.yaml"), 'packages: ["test/worker"]');
  for (const member of ["worker", "plugin-host"]) {
    yield* fs.makeDirectory(join(dir, "test", member), { recursive: true });
  }
  const events = yield* Queue.unbounded<string>();
  yield* watchPackages(dir, key => { Queue.offerUnsafe(events, key ?? "ready"); }).pipe(Effect.forkScoped());
  expect(yield* Queue.take(events)).toBe("ready");
  const before = yield* inspectionFingerprint(dir);
  yield* fs.writeFileString(join(dir, "test/plugin-host/types.ts"), "export {}");
  expect(yield* inspectionFingerprint(dir)).toBe(before);
  const source = join(dir, "test/plugin-host/types.ts");
  yield* fs.rename(source, join(dir, "test/worker/types.ts"));
  expect(yield* Queue.take(events)).toBe("packages");
  expect(yield* inspectionFingerprint(dir)).not.toBe(before);
  expect(yield* Queue.take(events).pipe(Effect.timeoutOption("100 millis"))).toEqual(Option.none());
}))));

test("only GET on the fixed inventory path can read, and broken metadata fails closed", () => run(Effect.scoped(Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* fs.makeTempDirectoryScoped();
  const office = { dir, launcher: "office", name: "demo" };
  const read = (path: string, method = "GET") => handle({ office, path, request: new Request(`http://localhost${path}`, { method }) });
  expect((yield* read("/packages", "POST")).status).toBe(405);
  expect((yield* read("/packages/office")).status).toBe(404);
  expect((yield* read("/packages?path=outside")).status).toBe(404);
  yield* writeDesired(dir, { ok: true, fingerprint: yield* inspectionFingerprint(dir), packages: [], jobs: [] });
  expect((yield* read("/packages")).status).toBe(200);
  yield* fs.writeFileString(join(dir, ".office/runtime/desired.json"), "PRIVATE");
  const response = yield* read("/packages");
  expect(response.status).toBe(503);
  expect(yield* Effect.promise(() => response.text())).not.toContain("PRIVATE");
}))));
