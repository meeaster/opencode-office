import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { ConfigProvider, Effect, Schema } from "effect";

import { cron } from "../../../packages/cron/handles.ts";
import { loadSelection, Office, replayDeclaration, withSlot } from "../../../sdk/selection.ts";
import { expectOfficeError, failureOf, run } from "../../../test/support/effect.ts";
import { fakeMise, pinnedWorld } from "../../../test/support/mise.ts";
import { pin } from "../../commands/pin.ts";
import { fixtureSfw, installedTree } from "../../launcher/test/project.fixture.ts";
import { installProject } from "../../project/install.ts";
import { runAppliedJob } from "../jobs.ts";
import { sha256 } from "../../lib/hash.ts";
import { loadOffice } from "../../office.ts";
import type { Installation } from "../../project/receipt.ts";
import { OfficeConfig } from "../../schema.ts";
import { gatherProject } from "../../typed-gather.ts";
import { fingerprint } from "../inputs.ts";
import { beginApplication, completeApplication, readCompleted, recordPath } from "../record.ts";
import { replayProject, replaySelection } from "../replay.ts";
import { packageDigest, stagePackages } from "../stage.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "office-record-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function isolated<A, E, R>(effect: Effect.Effect<A, E, R>) {
  return Effect.provideService(effect, ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({
    env: { HOME: dir, XDG_STATE_HOME: join(dir, "state") },
  }));
}

async function fixture() {
  const root = join(dir, "studio");
  const folder = join(root, "packages/preview");
  mkdirSync(folder, { recursive: true });
  symlinkSync(resolve("node_modules"), join(root, "node_modules"));
  const declaration = join(folder, "declaration.ts");
  const source = `
    import { Effect, Schema } from "effect";
    import { Package } from ${JSON.stringify(resolve("sdk/index.ts"))};
    export const Preview = Package.declare(import.meta.url, { id: "preview", description: "Preview" },
      Package.define({
        settings: Schema.Struct({
          count: Schema.NumberFromString,
          enabled: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(true))),
        }),
        check: ({ settings }) => Effect.succeed([{ level: "warning", message: "count: " + settings.count }]),
      }));
  `;
  writeFileSync(declaration, source);
  writeFileSync(join(root, "office.ts"), 'throw new Error("owner must not run")');
  const identity = { name: "studio", state: join(dir, "runtime"), git: { credentials: "gh" } } as const;
  const input = { count: "4" };
  const selection = await loadSelection(async () => {
    const url = pathToFileURL(declaration).href;
    const call = replayDeclaration(url, await import(url), input);
    return { default: Office.define(identity, Effect.asVoid(withSlot("Media.preview", call))) };
  }, root);
  const office = await run(isolated(loadOffice(root, Schema.decodeUnknownSync(OfficeConfig)({
    ...identity, packages: [{ name: "preview", settings: input }], opencode: { url: "http://localhost:49374" },
  }))));
  const installation: Installation = {
    root, graph: sha256("installed"), coreRevision: "a".repeat(40), minimumReleaseAgeHours: 72,
    collections: [{ name: "@me/preview", folder, version: "1.0.0", peers: {}, manifest: sha256("manifest") }],
  };
  const jobs = [
    { id: "package.preview.check", owner: "preview", schedule: "@daily", calendar: "daily", script: join(root, ".office/packages/preview/check.sh") },
    { id: "office.local", owner: "office", schedule: "@daily", calendar: "daily", script: join(root, "local.sh") },
  ];
  const candidate = { selection, installation, office, jobs, fingerprint: sha256("owner"), deliveries: { preview: sha256("delivered") } };
  const file = await run(isolated(recordPath(root)));
  return { candidate, root, installation, declaration, file };
}

test("private completed bindings restore callbacks and projected jobs without importing a throwing owner", async () => {
  const { candidate, root, installation, file } = await fixture();
  const pending = await run(isolated(beginApplication(candidate)));
  expectOfficeError(await failureOf(isolated(replaySelection(installation))), "incomplete");
  await run(isolated(completeApplication(pending)));

  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(file.startsWith(root)).toBe(false);
  const text = readFileSync(file, "utf8");
  expect(text).not.toContain("file://");
  expect(text).not.toContain("count: ");
  const record = await run(isolated(readCompleted(root)));
  expect(record.office).toEqual(candidate.office);
  expect(record.jobs).toEqual(candidate.jobs);
  expect(record.deliveries).toEqual(candidate.deliveries);
  expect(record.packages[0].module).toBe("declaration.ts");
  const replay = await run(isolated(replaySelection(installation)));
  expect(replay.identity).toEqual(candidate.selection.identity);
  const [item] = replay.packages;
  expect(item.slot).toBe("Media.preview");
  expect(item.input).toEqual({ count: "4" });
  expect(item.settings).toEqual({ count: 4, enabled: true });
  expect(item.definition.check).toBeFunction();
  expect(Object.isFrozen(item.settings)).toBe(true);
});

test("another begin invalidates prior completion and stale finish tokens", async () => {
  const { candidate, root } = await fixture();
  const first = await run(isolated(beginApplication(candidate)));
  await run(isolated(completeApplication(first)));
  const second = await run(isolated(beginApplication(candidate)));
  expectOfficeError(await failureOf(isolated(completeApplication(first))), "superseded");
  expectOfficeError(await failureOf(isolated(readCompleted(root))), "incomplete");
  await run(isolated(completeApplication(second)));
  expect((await run(isolated(readCompleted(root)))).token).toBe(second.token);
});

test("a graph change or even valid unsynced local code prevents replay, while the data projection stays readable", async () => {
  const { candidate, root, installation, declaration } = await fixture();
  await run(isolated(beginApplication(candidate).pipe(Effect.flatMap(completeApplication))));
  expectOfficeError(await failureOf(isolated(replaySelection({ ...installation, graph: sha256("new graph") }))), "graph differs");
  writeFileSync(join(dirname(declaration), "helper.ts"), "export const changed = true");
  expectOfficeError(await failureOf(isolated(replaySelection(installation))), "preview: package contents changed");
  expect((await run(isolated(readCompleted(root)))).jobs).toEqual(candidate.jobs);
});

test("invalid locators, redirected declarations and changed settings fail before callback dispatch", async () => {
  const { candidate, file, installation, declaration } = await fixture();
  await run(isolated(beginApplication(candidate).pipe(Effect.flatMap(completeApplication))));
  const text = readFileSync(file, "utf8");
  writeFileSync(file, text.replace('"module":"declaration.ts"', '"module":"../../office.ts"'));
  expectOfficeError(await failureOf(isolated(replaySelection(installation))), "Invalid applied record");
  writeFileSync(file, text.replace('"module":"declaration.ts"', '"module":"other.ts"'));
  expectOfficeError(await failureOf(isolated(replaySelection(installation))), "Inconsistent applied record");
  writeFileSync(file, text.replace('"enabled":true', '"enabled":false'));
  expectOfficeError(await failureOf(isolated(replaySelection(installation))), "decoded settings differ");
  writeFileSync(file, text);
  rmSync(declaration);
  symlinkSync(join(installation.root, "office.ts"), declaration);
  expectOfficeError(await failureOf(isolated(replaySelection(installation))), "redirected");
});

test("staged cron jobs use delivered paths and replay re-gathers active adapters with recorded settings", async () => {
  const root = join(dir, "studio");
  const folder = join(root, "packages/digest");
  const stage = join(dir, "staged");
  const owner = join(root, "office.ts");
  mkdirSync(stage);
  mkdirSync(folder, { recursive: true });
  mkdirSync(join(root, "node_modules/@office"), { recursive: true });
  symlinkSync(resolve("."), join(root, "node_modules/@office/core"));
  symlinkSync(resolve("node_modules/effect"), join(root, "node_modules/effect"));
  writeFileSync(owner, `
    import { Effect } from "effect";
    import { Office } from "@office/core";
    import { Standard } from "@office/core/standard";
    import { Digest } from "./packages/digest/index.ts";
    export default Office.define({ name: "studio" }, Effect.gen(function* () {
      yield* Digest({ name: "brief" });
      yield* Standard();
    }));
  `);
  writeFileSync(join(folder, "index.ts"), `
    import { Package } from "@office/core/sdk";
    import { Schema } from "effect";
    export const Digest = Package.declare(import.meta.url,
      { id: "digest", description: "Daily reports", integrations: { cron: "./adapter.ts" } },
      Package.define({ settings: Schema.Struct({ name: Schema.String }) }));
  `);
  writeFileSync(join(folder, "adapter.ts"), `
    import { Package } from "@office/core/sdk";
    import { cron } from "@office/core/cron/handles";
    export default Package.integration()({
      setup: ctx => cron.jobs.add(ctx, { name: ctx.settings.name, schedule: "0 6 * * *", script: "run.sh" })
    });
  `);
  writeFileSync(join(folder, "run.sh"), "exit 0");
  const coreRevision = "b".repeat(40);
  const target = { version: "1.0.0", peers: {}, manifest: sha256("manifest") };
  const installation: Installation = {
    root, graph: sha256("installed"), coreRevision, minimumReleaseAgeHours: 72,
    collections: [
      { ...target, name: "@office/core", folder: resolve("."), commit: coreRevision },
      { ...target, name: "@me/digest", folder },
    ],
  };
  const mise = fakeMise(pinnedWorld(owner)).layer;
  const project = await run(isolated(gatherProject(installation).pipe(Effect.provide(mise))));
  await run(isolated(pin(project.office)));
  const staged = await run(isolated(stagePackages(project.office, project.gather.packages, stage)));
  const before = await run(isolated(fingerprint(root)));
  const pending = await run(isolated(beginApplication({ ...project, installation, staged, fingerprint: before })));
  await run(isolated(completeApplication(pending)));
  writeFileSync(owner, 'throw new Error("broken owner")');
  expectOfficeError(await failureOf(isolated(replayProject(installation, "up").pipe(Effect.provide(mise)))), "selection inputs changed");
  const replay = await run(isolated(replayProject(installation).pipe(Effect.provide(mise))));
  const officeTools = replay.record.toolInputs.find(item => item.entry.name === "office");
  expect(officeTools?.claims.required.find(tool => tool.name === "age")?.bin).toEqual(["age", "age-keygen"]);
  expect(officeTools?.settings).toEqual({});
  expect(replay.record.packages[0].active).toEqual([{ provider: "cron", module: "adapter.ts" }]);
  expect(replay.record.jobs.find(job => job.id === "package.digest.brief")?.script).toBe(join(root, ".office/packages/digest/run.sh"));
  expect(replay.gather.entries(cron.jobs).find(row => row.owner === "digest")?.value.name).toBe("brief");
});

test("timers use live owner scripts and verified deliveries without gathering broken owner code", async () => {
  const { root, candidate, declaration } = await fixture();
  rmSync(join(root, "node_modules"));
  writeFileSync(join(root, "package.json"), JSON.stringify({
    name: "studio", private: true, office: { format: 1 },
    dependencies: { "@office/core": "git+https://example.org/office.git#main", effect: "4.2.1", "@effect/platform-bun": "4.2.1" },
  }));
  writeFileSync(join(root, "pnpm-workspace.yaml"), `packages: ["test/plugin-host"]
minimumReleaseAge: 4320
autoInstallPeers: false
strictPeerDependencies: true
blockExoticSubdeps: true
`);
  await installedTree(dir, root, join(dir, "data"));
  const installed = await run(isolated(installProject(root, {
    tools: { pnpm: join(dir, "bin/pnpm"), sfw: fixtureSfw(join(dir, "data")) },
  })));
  const [delivered, live] = candidate.jobs;
  mkdirSync(dirname(delivered.script), { recursive: true });
  writeFileSync(delivered.script, "exit 23");
  writeFileSync(live.script, "exit 1");
  const pending = await run(isolated(beginApplication({
    ...candidate, installation: { ...candidate.installation, graph: installed.graph },
    deliveries: { preview: await run(packageDigest(dirname(delivered.script))) },
  })));
  await run(isolated(completeApplication(pending)));
  writeFileSync(declaration, "throw Error('do not gather')");
  writeFileSync(join(root, "pnpm-lock.yaml"), "changed");
  writeFileSync(live.script, 'test -n "$OFFICE_CRON_COMMAND" && echo "$PWD" > ran');
  const job = (id: string) => isolated(runAppliedJob(root, ["cron", "run", id]));
  expect(await run(job(live.id))).toBe(0);
  expect(readFileSync(join(root, "ran"), "utf8").trim()).toBe(root);
  expect(await run(job(delivered.id))).toBe(23);
  expectOfficeError(await failureOf(job("office.removed")), "stale timer");
  writeFileSync(delivered.script, "exit 0");
  expectOfficeError(await failureOf(job(delivered.id)), "differs from its receipt");
  rmSync(live.script);
  symlinkSync(delivered.script, live.script);
  expectOfficeError(await failureOf(job(live.id)), "without redirects");
});
