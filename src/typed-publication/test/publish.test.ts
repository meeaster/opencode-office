import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { ConfigProvider, Effect } from "effect";
import { expectOfficeError, failureOf, run } from "../../../test/support/effect.ts";
import { git } from "../../../test/support/git.ts";
import { fakeMise, pinnedWorld } from "../../../test/support/mise.ts";
import { sharedToolsLock } from "../../../test/support/test-package.ts";
import { pin } from "../../commands/pin.ts";
import type { DesiredProject } from "../../desired.ts";
import { sha256 } from "../../lib/hash.ts";
import { pendingHook } from "../../loader/lifecycle/shutdown.ts";
import type { Installation } from "../../project/receipt.ts";
import { gatherProject } from "../../typed-gather.ts";
import { fingerprint, resolutionKey } from "../inputs.ts";
import { publishProject } from "../../commands/publication.ts";
import { readCompleted } from "../record.ts";

const core = resolve(import.meta.dir, "../../..");
let dir: string;
let root: string;
const path = (file: string) => join(root, file);
const read = (file: string) => readFileSync(path(file), "utf8");
function write(file: string, text: string) {
  mkdirSync(dirname(path(file)), { recursive: true });
  writeFileSync(path(file), text);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "typed-sync-"));
  root = join(dir, "studio");
  mkdirSync(path("node_modules/@office"), { recursive: true });
  symlinkSync(core, path("node_modules/@office/core"));
  symlinkSync(join(core, "node_modules/effect"), path("node_modules/effect"));
  git(["init", "-q"], root);
  write("office.lock", sharedToolsLock("  core:bun: { version: 1.4.4 }"));
  write("config/helper.ts", "export const count = 1;");
  write("office.ts", `
    import { Effect } from "effect";
    import { Office } from "@office/core";
    import { Standard } from "@office/core/standard";
    import { Local } from "./packages/local/index.ts";
    import { count } from "./config/helper.ts";
    import { appendFileSync, existsSync } from "node:fs";
    export default Office.define({ name: "studio" }, Effect.gen(function* () {
      appendFileSync(import.meta.dir + "/evaluations", "1");
      yield* Standard();
      if (!existsSync(import.meta.dir + "/withdraw")) yield* Local({ count });
    }));
  `);
  write("packages/local/index.ts", `
    import { Effect, FileSystem, Schema } from "effect";
    import { Package, PackageError } from "@office/core/sdk";
    import { cron } from "@office/core/cron/handles";
    import { opencode } from "@office/core/opencode/handles";
    export const Local = Package.declare(import.meta.url, {
      id: "sample", description: "Local sample", requires: ["cron", "opencode"],
    }, Package.define({
      settings: Schema.Struct({ count: Schema.Number }),
      setup: ctx => Effect.gen(function* () {
        yield* cron.jobs.add(ctx, { name: "demo", schedule: "@daily", script: "run.sh" });
        yield* opencode.plugins.add(ctx, { directory: "plugin" });
      }),
      requireResolved: ({ office, phase }) => Effect.gen(function* () {
        if (phase === "sync" && (yield* (yield* FileSystem.FileSystem).exists(office.dir + "/unresolved"))) {
          return yield* new PackageError({ message: "resolve sample first" });
        }
      }),
      prepareSync: ({ office, stagingDir, resolutionKey, entries }) => Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        if (yield* fs.exists(office.dir + "/fail-prepare")) return yield* new PackageError({ message: "cannot prepare sample" });
        const row = entries(cron.jobs).find(row => row.owner === "sample");
        if (row.source.dir !== import.meta.dir || row.folder === row.root || row.folder === row.source.dir) {
          return yield* new PackageError({ message: "expected a staged entry with its original module directory" });
        }
        yield* fs.writeFileString(stagingDir + "/resolution", resolutionKey);
        return { publish: ({ exclude }) => Effect.gen(function* () {
          const observed = yield* fs.readFileString(office.dir + "/observed");
          yield* fs.writeFileString(office.dir + "/published", observed + "|" + (yield* fs.readFileString(stagingDir + "/resolution")));
          yield* exclude(["published"]);
          return ["published sample"];
        }) };
      }),
      sync: ({ office, entries }) => Effect.gen(function* () {
        const row = entries(cron.jobs).find(row => row.owner === "sample");
        const fs = yield* FileSystem.FileSystem;
        if (yield* fs.exists(office.dir + "/fail-hook")) return yield* new PackageError({ message: "broken hook" });
        const snapshot = JSON.parse(yield* fs.readFileString(office.dir + "/.office/runtime/settings.json"));
        yield* fs.writeFileString(office.dir + "/observed", [row.folder, row.root, snapshot.packages.sample.count].join("|"));
      }),
      fullSync: ({ office }) => Effect.succeed([{ item: "full", run: () => Effect.gen(function* () {
        yield* (yield* FileSystem.FileSystem).writeFileString(office.dir + "/full", "ran");
        return { ok: true };
      }) }]),
    }));
  `);
  write("packages/local/plugin/index.ts", "export default () => ({});");
  write("packages/local/run.sh", "exit 0");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function isolated<A, E, R>(effect: Effect.Effect<A, E, R>) {
  return effect.pipe(
    Effect.provide(fakeMise(pinnedWorld(path("office.ts"))).layer),
    Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({
      env: { HOME: dir, XDG_STATE_HOME: join(dir, "state"), XDG_DATA_HOME: join(dir, "data") },
    })),
  );
}

async function candidate(): Promise<DesiredProject> {
  const metadata = { version: "1.0.0", peers: {}, manifest: sha256("manifest") };
  const installation: Installation = {
    root, graph: sha256("installed"), minimumReleaseAgeHours: 72, coreRevision: "a".repeat(40),
    collections: [
      { ...metadata, name: "@office/core", folder: core, commit: "a".repeat(40) },
      { ...metadata, name: "@me/local", folder: path("packages/local") },
    ],
  };
  const fingerprintBefore = await run(fingerprint(root));
  const project = await run(isolated(gatherProject(installation)));
  await run(isolated(pin(project.office)));
  return { ...project, installation, fingerprintBefore, inspectionBefore: undefined };
}

const publish = (project: DesiredProject, packagesOnly = true) => isolated(publishProject(project, project.fingerprintBefore, { packagesOnly }));
const current = () => run(isolated(readCompleted(root)));

test("one evaluation publishes real packages, settings, plugins and jobs before full-only work", async () => {
  const project = await candidate();
  expect(await run(publish(project))).toContain("package sample: published sample");
  expect(git(["check-ignore", "published"], root)).toBe("published");
  expect(read("published")).toBe(read("observed") + "|" + await run(resolutionKey(root, project.installation.graph)));
  const target = path(".office/packages/sample");
  expect(read("observed")).toBe(`${target}|${target}|1`);
  expect(read(".office/packages/sample/run.sh")).toBe("exit 0");
  expect(read(".opencode/plugins/sample/index.js")).toContain("__officeBinding");
  expect((await current()).jobs.find(job => job.owner === "sample")?.script).toBe(join(target, "run.sh"));
  expect(existsSync(path("packages/node_modules/@office"))).toBe(false);
  expect(existsSync(path("full"))).toBe(false);
  const first = statSync(target).ino;
  await run(publish(project, false));
  expect(statSync(target).ino).toBe(first);
  expect(read("full")).toBe("ran");
  expect(read("evaluations")).toBe("1");
  expect(git(["check-ignore", ".opencode/plugins/sample/index.js"], root)).toBe(".opencode/plugins/sample/index.js");
});

test("unresolved pins, stale inputs and changed delivery folders leave the completed record intact", async () => {
  const project = await candidate();
  await run(publish(project));
  const { token } = await current();
  write("unresolved", "");
  expectOfficeError(await failureOf(publish(project)), "resolve sample first");
  rmSync(path("unresolved"));
  write("config/helper.ts", "export const count = 2;");
  expectOfficeError(await failureOf(publish(project)), "superseded");
  write("config/helper.ts", "export const count = 1;");
  write(".office/packages/sample/run.sh", "foreign");
  expectOfficeError(await failureOf(publish(project)), "changed since sync");
  expect(read(".office/packages/sample/run.sh")).toBe("foreign");
  expect((await current()).token).toBe(token);
});

test("a failed preparation preserves the completed record and delivered files", async () => {
  await run(publish(await candidate()));
  const previous = await current();
  write("packages/local/run.sh", "exit 1");
  write("fail-prepare", "");
  expectOfficeError(await failureOf(publish(await candidate())), "package sample: its prepareSync failed: cannot prepare sample");
  expect(await current()).toEqual(previous);
  expect(read(".office/packages/sample/run.sh")).toBe("exit 0");
});

test("a failed hook leaves an incomplete receipt and a retry can finish", async () => {
  const project = await candidate();
  write("fail-hook", "");
  expectOfficeError(await failureOf(publish(project)), "broken hook");
  expectOfficeError(await failureOf(isolated(readCompleted(root))), "incomplete");
  expect(existsSync(path(".opencode/plugins/sample/index.js"))).toBe(false);
  rmSync(path("fail-hook"));
  await run(publish(project));
  expect((await current()).phase).toBe("complete");
});

test("plugin conflicts block even a first package publication", async () => {
  const project = await candidate();
  write(".opencode/plugins/sample/index.js", "owner");
  expectOfficeError(await failureOf(publish(project)), "plugin");
  expect(read(".opencode/plugins/sample/index.js")).toBe("owner");
  expect(existsSync(path(".office/packages/sample"))).toBe(false);
  expect(existsSync(path(".office/runtime/settings.json"))).toBe(false);
});

test("withdrawal removes only recorded deliveries and keeps authored and unrelated files", async () => {
  await run(publish(await candidate()));
  write(".office/packages/unrelated/owner", "keep");
  write("withdraw", "");
  await run(publish(await candidate()));
  expect(existsSync(path(".office/packages/sample"))).toBe(false);
  expect(existsSync(path(".opencode/plugins/sample"))).toBe(false);
  expect(read("packages/local/run.sh")).toBe("exit 0");
  expect(read(".office/packages/unrelated/owner")).toBe("keep");
  expect((await current()).deliveries.sample).toBeUndefined();
});

test("a pending shutdown binding blocks withdrawal before switching packages", async () => {
  await run(publish(await candidate()));
  const record = await current();
  await run(isolated(pendingHook(record, "sample")));
  write("withdraw", "");
  expectOfficeError(await failureOf(publish(await candidate())), "pending down hooks");
  expect(read(".office/packages/sample/run.sh")).toBe("exit 0");
  expect((await current()).token).toBe(record.token);
});
