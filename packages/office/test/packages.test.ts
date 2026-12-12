import { expect, test } from "bun:test";
import { join, relative } from "node:path";
import { Effect, FileSystem, Queue } from "effect";
import { requiredPackages } from "../../../src/loader/sources/selection.ts";
import { run } from "../../../test/support/effect.ts";
import { handle } from "../desktop.ts";
import { watchPackages } from "../desktop/server/events.ts";
import { core, inventory } from "../desktop/server/inventory.ts";

test("the package index includes every implicit name", () => {
  expect(core.toSorted()).toEqual(requiredPackages.toSorted());
});

test("joins current selection, links and receipts without exposing settings, credentials or foreign paths", () => run(Effect.scoped(Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* fs.makeTempDirectoryScoped();
  const links = join(dir, ".office/node_modules/@office");
  yield* fs.makeDirectory(join(links, "sdk"), { recursive: true });
  const remote = { name: "reports", repo: "https://me:PRIVATE@example.org/team/repo?token=PRIVATE", path: "reports", ref: "v1", track: "v*" };
  const settings = { token: "PRIVATE" };
  const write = (file: string, value: unknown) => fs.writeFileString(join(dir, file), JSON.stringify(value));
  yield* write("office.yaml", { packages: [remote, { name: "secrets", settings }, { name: "preview" }, { name: "absent" }, { name: "foreign" }] });
  yield* write(".office/selection.json", [{ name: "preview", settings }, remote, { name: "old" }]);
  yield* write(".office/unavailable.json", ["rejected"]);
  yield* write("office.lock", { packages: { reports: { ...remote, commit: "a".repeat(40) } } });
  for (const name of ["office", "tools", "old", "preview", "reports", "foreign"]) {
    const folder = name === "foreign" ? "outside" : name === "preview" ? "packages/preview" : `.office/packages/${name}`;
    yield* fs.makeDirectory(join(dir, folder), { recursive: true });
    yield* fs.symlink(relative(links, join(dir, folder)), join(links, name));
    yield* write(`${folder}/package.json`, {
      name: `@office/${name}`, description: name === "foreign" ? "PRIVATE" : "Example",
      office: { definition: "./office.ts", integrations: { "@office/desktop": "./desktop.ts" }, dependencies: name === "tools" ? [] : ["@office/tools"] },
    });
    yield* write(`${folder}/.source.json`, name === "reports" ? { ...remote, commit: "b".repeat(40) } : { office: "1", commit: "abc1234" });
  }
  yield* fs.makeDirectory(join(dir, "packages/preview/skills/review"), { recursive: true });
  yield* write("packages/preview/skills/review/SKILL.md", "PRIVATE");
  yield* write("packages/preview/plugin", "not a directory");
  yield* fs.symlink(join(dir, "outside"), join(dir, "packages/preview/desktop"));
  yield* fs.makeDirectory(join(dir, "outside/ui"));
  yield* write("outside/ui/Cargo.toml", "PRIVATE");
  const data = yield* inventory(dir);
  const get = (name: string) => data.find(p => p.name === name);
  expect(JSON.stringify(data)).not.toContain("PRIVATE");
  expect(get("sdk")).toBeUndefined();
  expect(get("secrets")).toMatchObject({ selection: "office.yaml", origin: "Core" });
  expect(get("office")).toMatchObject({ selection: "Implicit core", commit: "abc1234", status: "Installed" });
  expect(get("reports")).toMatchObject({ repository: "example.org/team/repo", issues: ["Installed commit differs from office.lock."], track: "v*" });
  expect(get("preview")).toMatchObject({ origin: "Local", dependencies: ["tools"], integrations: ["desktop"], contributions: ["Skill · review"] });
  expect(get("old")).toMatchObject({ installed: true, status: "Review" });
  expect(get("foreign")?.status).toBe("Missing");
  expect(get("absent")?.status).toBe("Missing");
  expect(get("rejected")?.status).toBe("Rejected");
  yield* write(".office/packages/reports/.source.json", { ...remote, commit: "a".repeat(40) });
  expect((yield* inventory(dir)).find(p => p.name === "reports")?.issues).toEqual([]);
  yield* write("office.yaml", { packages: [{ ...remote, repo: "git@new.example:team/repo", path: "new", ref: "v2" }] });
  yield* fs.remove(join(links, "tools"));
  const changed = yield* inventory(dir);
  expect(JSON.stringify(changed)).not.toContain("PRIVATE");
  expect(changed.find(p => p.name === "reports")).toMatchObject({
    status: "Drift", repository: "new.example/team/repo", installedRepository: "example.org/team/repo",
    installedPath: "reports", installedRef: "v1",
  });
  expect(changed.find(p => p.name === "office")?.issues).toContain("Required package tools is not installed.");
}))));

test("package watches follow newly published links and their local manifests", () => run(Effect.scoped(Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* fs.makeTempDirectoryScoped();
  const links = join(dir, ".office/node_modules/@office");
  const folder = join(dir, "packages/demo");
  yield* fs.makeDirectory(links, { recursive: true });
  yield* fs.makeDirectory(folder, { recursive: true });
  const events = yield* Queue.unbounded<string>();
  yield* watchPackages(dir, key => { Queue.offerUnsafe(events, key ?? "ready"); }).pipe(Effect.forkScoped());
  expect(yield* Queue.take(events)).toBe("ready");
  yield* fs.symlink(relative(links, folder), join(links, "demo"));
  expect(yield* Queue.take(events)).toBe("ready");
  yield* fs.writeFileString(join(folder, "package.json"), "{}");
  expect(yield* Queue.take(events)).toBe("packages");
}))));

test("only GET on the fixed inventory path can read, and broken metadata fails closed", () => run(Effect.scoped(Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* fs.makeTempDirectoryScoped();
  const office = { dir, launcher: "office", name: "demo" };
  const read = (path: string, method = "GET") => handle({ office, path, request: new Request(`http://localhost${path}`, { method }) });
  expect((yield* read("/packages", "POST")).status).toBe(405);
  expect((yield* read("/packages/office")).status).toBe(404);
  expect((yield* read("/packages?path=outside")).status).toBe(404);
  yield* fs.makeDirectory(join(dir, ".office/node_modules/@office"), { recursive: true });
  yield* fs.writeFileString(join(dir, ".office/selection.json"), "[]");
  yield* fs.writeFileString(join(dir, ".office/unavailable.json"), "[]");
  yield* fs.writeFileString(join(dir, "office.yaml"), "name: demo");
  expect((yield* read("/packages")).status).toBe(200);
  yield* fs.writeFileString(join(dir, "office.yaml"), "packages: [PRIVATE");
  const response = yield* read("/packages");
  expect(response.status).toBe(503);
  expect(yield* Effect.promise(() => response.text())).not.toContain("PRIVATE");
}))));
