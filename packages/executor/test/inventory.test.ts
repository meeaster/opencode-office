// The inventory, read from files only: the office's root apps and the folders packages contribute,
// rejected before any request when a contribution leaves its package, lacks package.json, or
// shares a slug.
import { workspaceSource } from "../../../test/support/package-source.ts";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { Effect, Schema } from "effect";
import type { Entry } from "@office/core/sdk";
import { failureOf, run } from "../../../test/support/effect.ts";
import type { App } from "../handles.ts";
import { appFolders as folders } from "../inventory.ts";
import definition from "../office.ts";
import { settingsSchema } from "../settings.ts";
import { recordContributed } from "../record.ts";
import { contributedFile, sessionText } from "../session.ts";

let dir: string;

const appFolders = (...args: Parameters<typeof folders>) => run(folders(...args));

/** The message of the PackageError appFolders fails with. */
async function refusal(...args: Parameters<typeof folders>): Promise<string> {
  const failure = await run(Effect.flip(folders(...args)));

  expect(failure._tag).toBe("PackageError");

  return failure.message;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "office-executor-inventory-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function write(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

/** Package `demo`'s contribution of `directory`, as office attaches it: namespace `widget` and its settings. */
const contribution = (directory = "executor-app"): Entry<App> => ({
  value: { directory }, owner: "demo", namespace: "widget", settings: { app: true },
  source: workspaceSource(join(dir, "packages/demo")), folder: join(dir, "packages/demo"), root: join(dir, "packages/demo"),
});

test("the office's apps are root executor-apps/<slug>/ by folder name, beside contributed ones under their package's namespace and settings; an app in a top-level folder's executor-apps/ is not the office's", async () => {
  for (const slug of ["assistant", "builder"]) {
    write(join(dir, `executor-apps/${slug}/package.json`), "{}\n");
  }
  write(join(dir, "executor-apps/notes/README.md"), "no package.json: not an app\n");
  write(join(dir, "work/executor-apps/stale/package.json"), "{}\n");
  write(join(dir, "packages/demo/executor-app/package.json"), "{}\n");

  const apps = await appFolders(dir, [], [contribution()]);

  expect(apps.toSorted((a, b) => a.slug.localeCompare(b.slug)).map(({ slug, where, contributor }) => [slug, where, contributor])).toEqual([
    ["assistant", "executor-apps/assistant", undefined],
    ["builder", "executor-apps/builder", undefined],
    ["widget", "packages/demo/executor-app", { name: "demo", settings: { app: true } }],
  ]);
});

test("a contributed app can't share a slug with one of the office's own, and two sources are both named", async () => {
  write(join(dir, "packages/demo/executor-app/package.json"), "{}\n");
  write(join(dir, "executor-apps/widget/package.json"), "{}\n");

  expect(await refusal(dir, [], [contribution()])).toContain("packages/demo/executor-app and executor-apps/widget both deploy the Executor app widget; rename one of them");
});

test("a contribution outside its package, through a path or a link, or without package.json names the package and the path", async () => {
  write(join(dir, "packages/elsewhere/package.json"), "{}\n");
  expect(await refusal(dir, [], [contribution("../elsewhere")])).toContain("package demo: its Executor app ../elsewhere is outside the package");
  expect(await refusal(dir, [], [contribution(join(dir, "packages/elsewhere"))])).toContain("is outside the package");

  mkdirSync(join(dir, "packages/demo"), { recursive: true });
  symlinkSync(join(dir, "packages/elsewhere"), join(dir, "packages/demo/linked"));
  expect(await refusal(dir, [], [contribution("linked")])).toContain("package demo: its Executor app linked is outside the package");

  expect(await refusal(dir, [], [contribution("missing")])).toContain("package demo: its Executor app missing has no package.json");
});

test("an adoption marker needs its folder's catalog ID, listed in catalog_apps", async () => {
  write(join(dir, "executor-apps/github/package.json"), "{}\n");
  write(join(dir, "executor-apps/github/.office-catalog"), "github\n");

  expect((await appFolders(dir, ["github"], [])).map(folder => folder.adopted)).toEqual([true]);
  expect(await refusal(dir, [], [])).toContain("an adopted Executor app must be in executor-apps/<catalog-id> and listed in the executor package's catalog_apps setting");
});

test("sync only rewrites contributed apps when their session text changes", async () => {
  const path = join(dir, contributedFile);
  const manifest = join(dir, "packages/demo/executor-app/package.json");
  const sync = async () => run(recordContributed(dir, await appFolders(dir, [], [contribution()])));
  write(manifest, '{"description":"First"}');
  await sync();
  chmodSync(path, 0o600);
  utimesSync(path, 1, 1);
  const before = statSync(path);
  write(manifest, '{"description":"First","version":"2.0.0"}');
  await sync();
  expect(statSync(path)).toMatchObject({ ino: before.ino, mtimeMs: before.mtimeMs, mode: before.mode });
  write(manifest, '{"description":"Other"}');
  await sync();
  expect(await Effect.runPromise(sessionText(dir, []))).toContain("(package demo): Other");
  expect(statSync(path)).toMatchObject({ ino: before.ino, mode: before.mode });
});

test("a session lists the office's apps as they are now, the contributed apps the last sync recorded inside their package with a package.json, and catalog-only apps", async () => {
  // The text needs no platform services: the package's OpenCode plugin builds it.
  expect(await Effect.runPromise(sessionText(dir, []))).toBe("");

  write(join(dir, "executor-apps/assistant/package.json"), '{"description":"Briefs and reports."}');
  write(join(dir, "packages/demo/executor-app/package.json"), '{"executor":{"title":"Widget"}}');
  await run(recordContributed(dir, await appFolders(dir, [], [contribution()])));

  expect((await Effect.runPromise(sessionText(dir, ["github", "assistant"]))).split("\n").filter(line => line.startsWith("- "))).toEqual([
    "- `github` (catalog)",
    "- `executor-apps/assistant/`: Briefs and reports.",
    "- `widget` (package demo): Widget",
  ]);
});

test("sync refuses malformed app manifests", async () => {
  write(join(dir, "executor-apps/example/package.json"), "{");
  const sync = definition.sync!({
    office: { dir, name: "studio", launcher: "office" }, machineData: join(dir, "state"),
    entries: () => [], settings: Schema.decodeUnknownSync(settingsSchema)({}),
    exclude: () => Effect.void, updateExcluded: () => Effect.succeed([]),
  });
  expect((await failureOf(sync)).message).toContain("package.json");
});
