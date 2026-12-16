import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { ConfigProvider, Effect, Layer, Schema } from "effect";

import { loadSelection, Office, replayDeclaration } from "../../../sdk/selection.ts";
import { failureOf, run } from "../../../test/support/effect.ts";
import { fakeMise, pinnedWorld } from "../../../test/support/mise.ts";
import { pin } from "../../commands/pin.ts";
import { deliveredPackages, prepareAppliedUp, runUpHooks } from "../../commands/compose.ts";
import { sha256 } from "../../lib/hash.ts";
import { pendingHook, shutdownApplied } from "../../loader/lifecycle/shutdown.ts";
import { release } from "../../commands/launcher/release.ts";
import { readMachine, writeMachine } from "../../features/machine/record.ts";
import { loadOffice } from "../../office.ts";
import type { Installation } from "../../project/receipt.ts";
import { OfficeConfig } from "../../schema.ts";
import { gatherProject } from "../../typed-gather.ts";
import { fingerprint } from "../inputs.ts";
import { checkRetirement, runAppliedUp } from "../lifecycle.ts";
import { beginApplication, completeApplication, readCompleted } from "../record.ts";
import { replayProject } from "../replay.ts";
import { stagePackages } from "../stage.ts";

let home: string;
let root: string;
let local: string;
let installation: Installation;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "office-lifecycle-"));
  root = join(home, "project");
  local = join(root, "packages/local");
  mkdirSync(local, { recursive: true });
  mkdirSync(join(root, "node_modules/@office"), { recursive: true });
  symlinkSync(resolve("."), join(root, "node_modules/@office/core"));
  symlinkSync(resolve("node_modules/effect"), join(root, "node_modules/effect"));
  writeFileSync(join(root, "office.ts"), 'throw new Error("must not evaluate owner");');
  const target = { version: "1.0.0", peers: {}, manifest: sha256("manifest") };
  const coreRevision = "a".repeat(40);
  installation = {
    root, coreRevision, minimumReleaseAgeHours: 72, graph: sha256("installed"),
    collections: [
      { ...target, name: "@office/core", folder: resolve("."), commit: coreRevision },
      { ...target, name: "@me/local", folder: local },
    ],
  };
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

function isolated<A, E, R>(effect: Effect.Effect<A, E, R>) {
  const config = ConfigProvider.fromEnv({ env: { HOME: home, XDG_STATE_HOME: join(home, "state") } });
  return effect.pipe(
    Effect.provide(fakeMise(pinnedWorld(join(root, "office.ts"))).layer),
    Effect.provideService(ConfigProvider.ConfigProvider, config),
  );
}

function declaration(id: string, metadata = "", fields = "") {
  const folder = join(local, id);
  mkdirSync(folder);
  writeFileSync(join(folder, "index.ts"), `
    import { appendFileSync, existsSync } from "node:fs";
    import { Package } from "@office/core/sdk";
    import { Effect, Schema } from "effect";
    export const Feature = Package.declare(import.meta.url, {
      id: "${id}", description: "fixture", ${metadata}
    }, Package.define({
      settings: Schema.Struct({ count: Schema.NumberFromString }),
      setup: () => { throw new Error("setup was evaluated"); },
      down: ({ settings, office }) => Effect.sync(() => {
        appendFileSync(office.dir + "/log", "${id}:" + settings.count + (office.git ? ":" + office.git.name : "") + "\\n");
        if (existsSync(office.dir + "/fail-${id}")) throw new Error("failed shutdown");
      }),
      ${fields}
    }));
  `);
}

async function complete(ids: Array<string>, count = "1") {
  const identity = { name: "studio", state: join(home, "runtime") };
  const selection = await loadSelection(async () => {
    const calls = [];
    for (const id of ids) {
      const url = pathToFileURL(join(local, id, "index.ts")).href;
      calls.push(replayDeclaration(url, await import(url), { count }));
    }
    return { default: Office.define(identity, Effect.all(calls, { discard: true })) };
  }, root);
  const office = await run(isolated(loadOffice(root, Schema.decodeUnknownSync(OfficeConfig)({
    ...identity, packages: ids.map(name => ({ name, settings: { count } })),
  }))));
  const pending = await run(isolated(beginApplication({ installation, office, selection, fingerprint: sha256("inputs") })));
  await run(isolated(completeApplication(pending)));
  return run(isolated(readCompleted(installation)));
}

test("down skips drift and transitive optional dependents, runs independent hooks without setup or adapters, and retries after repair", async () => {
  declaration("consumer", 'integrations: { provider: "./adapter.ts" }');
  writeFileSync(join(local, "consumer/adapter.ts"), 'throw new Error("adapter was evaluated");');
  declaration("provider");
  declaration("dependent", 'requires: ["consumer"]');
  declaration("independent");
  const record = await complete(["dependent", "consumer", "provider", "independent"]);
  await run(isolated(pendingHook(record, "dependent")));
  const changed = join(local, "provider/edited");
  writeFileSync(changed, "");
  const failed = await failureOf(isolated(shutdownApplied(installation)));
  expect(failed.message).toContain("package dependent: left out");
  expect(failed.message).toContain("package consumer: left out");
  expect(failed.message).toContain("package provider: left out");
  expect(readFileSync(join(root, "log"), "utf8")).toBe("independent:1\n");
  expect((await failureOf(isolated(checkRetirement(root, new Set())))).message).toContain("dependent");
  rmSync(changed);
  await run(isolated(shutdownApplied(installation)));
  expect(readFileSync(join(root, "log"), "utf8")).toContain("consumer:1");
  await run(isolated(checkRetirement(root, new Set())));
});

test("last start wins over a later sync and only successful stops clear pending evidence", async () => {
  declaration("one");
  declaration("two");
  const first = await complete(["one", "two"]);
  await run(isolated(pendingHook(first, "one")));
  await run(isolated(pendingHook(first, "two")));
  await complete(["one", "two"], "9");
  writeFileSync(join(root, "fail-one"), "");
  expect((await failureOf(isolated(shutdownApplied(installation)))).message).toContain("failed shutdown");
  expect(readFileSync(join(root, "log"), "utf8")).toBe("two:1\none:1\n");
  await run(isolated(checkRetirement(root, new Set(["one"]))));
  expect((await failureOf(isolated(checkRetirement(root, new Set())))).message).toContain("one");
  rmSync(join(root, "fail-one"));
  await run(isolated(shutdownApplied(installation)));
  expect(readFileSync(join(root, "log"), "utf8")).toEndWith("two:9\none:1\n");
});

test("release refuses while a package's down hook is pending, before touching any machine file, and proceeds once down ran", async () => {
  declaration("one");
  const record = await complete(["one"]);
  await run(isolated(pendingHook(record, "one")));
  // Without a machine claim, as an office whose only host use is timers has none.
  expect((await failureOf(isolated(release(root)))).message).toContain("packages one have pending down hooks; run office down first");
  const file = join(home, "owned");
  writeFileSync(file, "office's");
  await run(isolated(writeMachine({ office: { name: "studio", dir: root }, consented: "fixture", files: [{ kind: "file", path: file, sha256: sha256("office's"), package: null }] })));
  expect((await failureOf(isolated(release(root)))).message).toContain("packages one have pending down hooks; run office down first");
  expect(existsSync(file)).toBe(true);
  expect(await run(isolated(readMachine()))).toBeDefined();
  await run(isolated(shutdownApplied(installation)));
  await run(isolated(release(root)));
  expect(existsSync(file)).toBe(false);
  expect(await run(isolated(readMachine()))).toBeUndefined();
});

async function publish(ids: Array<string>, identity = '{ name: "studio" }') {
  writeFileSync(join(root, "office.ts"), `
    import { Office } from "@office/core";
    import { Standard } from "@office/core/standard";
    import { Effect } from "effect";
    ${ids.map(id => `import { Feature as ${id} } from "./packages/local/${id}/index.ts";`).join("\n")}
    export default Office.define(${identity}, Effect.gen(function* () {
      ${ids.map(id => `yield* ${id}({ count: "7" });`).join("\n")}
      yield* Standard();
    }));
  `);
  const project = await run(isolated(gatherProject(installation)));
  await run(isolated(pin(project.office)));
  const stage = join(home, "stage");
  mkdirSync(stage);
  const staged = await run(isolated(stagePackages(project.office, project.gather.packages, stage)));
  const pending = await run(isolated(beginApplication({
    ...project, installation, staged, fingerprint: await run(isolated(fingerprint(root))),
  })));
  renameSync(join(stage, "packages"), join(root, ".office/packages"));
  await run(isolated(completeApplication(pending)));
  return run(isolated(replayProject(installation, "up")));
}

test("resolution and start see the same held, upgraded, new or absent Compose definition", async () => {
  const ids = ["changed", "added", "plain"];
  for (const id of ids) {
    declaration(id, "", `
      setup: () => Effect.void,
      requireResolved: ({ phase, compose, office }) => Effect.sync(() => {
        if (phase === "up") appendFileSync(office.dir + "/resolved", JSON.stringify(["${id}", compose === undefined ? "absent" : compose]) + "\\n");
      }),
      up: ({ compose, office }) => Effect.sync(() => {
        appendFileSync(office.dir + "/started", JSON.stringify(["${id}", compose === undefined ? "absent" : compose]) + "\\n");
        return [];
      }),
    `);
  }
  const held = "services: { changed: { image: demo:1 } }\n";
  const changed = "services: { changed: { image: demo:2 } }\n";
  const added = "services: { added: { image: demo:3 } }\n";
  writeFileSync(join(local, "changed/compose.yaml"), changed);
  writeFileSync(join(local, "added/compose.yaml"), added);
  const { record, gather } = await publish(ids);
  const dir = join(record.office.state, "packages/changed");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "compose.yaml"), held);
  for (const upgrade of [false, true]) {
    const { office, packages, plan } = await run(isolated(prepareAppliedUp(record, gather, upgrade)));
    const fixtures = { ...packages, packages: packages.packages.filter(item => ids.includes(item.entry.name)) };
    await run(isolated(runUpHooks(office, fixtures, new Set(), record, upgrade, plan.active)));
    for (const file of ["resolved", "started"]) {
      const path = join(root, file);
      expect(readFileSync(path, "utf8").trim().split("\n")).toEqual([
        ["changed", upgrade ? changed : held], ["added", added], ["plain", "absent"],
      ].map(row => JSON.stringify(row)));
      rmSync(path);
    }
  }
});

test("up runs providers first and down runs their dependents first, across pending and completed bindings, with the recorded git identity", async () => {
  const hooks = `
    setup: () => Effect.void,
    up: ({ office }) => Effect.sync(() => { appendFileSync(office.dir + "/log", "up:ID\\n"); return []; }),
  `;
  declaration("consumer", 'requires: ["provider"]', hooks.replace("ID", "consumer"));
  declaration("provider", "", hooks.replace("ID", "provider"));
  declaration("loner", "", hooks.replace("ID", "loner"));
  // No up: its down comes from the completed record, not a pending run, and still runs before its provider's.
  declaration("watcher", 'requires: ["provider"]', "setup: () => Effect.void,");
  const ids = ["watcher", "consumer", "provider", "loner"];
  const { record, gather } = await publish(ids, '{ name: "studio", git: { name: "Office Bot", email: "bot@example.com" } }');
  const { office, packages } = await run(isolated(prepareAppliedUp(record, gather)));
  const fixtures = { ...packages, packages: packages.packages.filter(item => ids.includes(item.entry.name)) };
  await run(isolated(runUpHooks(office, fixtures, new Set(), record, false)));
  await run(isolated(shutdownApplied(installation)));
  expect(readFileSync(join(root, "log"), "utf8").trim().split("\n")).toEqual([
    "up:provider", "up:consumer", "up:loner",
    "watcher:7:Office Bot", "loner:7:Office Bot", "consumer:7:Office Bot", "provider:7:Office Bot",
  ]);
});

test("up requires current resolutions and records a down binding before a partially failed start", async () => {
  declaration("sample", "", `
    setup: () => Effect.void,
    requireResolved: ({ office, phase }) => existsSync(office.dir + "/ready")
      ? Effect.void : Effect.fail(new Error("not resolved for " + phase)),
    up: ({ upgrade }) => Effect.fail(new Error(upgrade ? "partial upgrade" : "partial start")),
  `);
  const { record, gather } = await publish(["sample"]);
  expect((await failureOf(isolated(prepareAppliedUp(record, gather)))).message).toContain("not resolved for up");
  await run(isolated(checkRetirement(root, new Set())));
  writeFileSync(join(root, "ready"), "");
  const packages = await run(isolated(deliveredPackages(record, gather)));
  expect(packages.packages[0].dir).toBe(join(root, ".office/packages/sample"));
  for (const upgrade of [false, true]) {
    const error = await failureOf(isolated(runUpHooks(record.office, packages, new Set(), record, upgrade)));
    expect(error.message).toContain(upgrade ? "partial upgrade" : "partial start");
  }
  expect((await failureOf(isolated(checkRetirement(root, new Set())))).message).toContain("sample");
  expect(existsSync(join(root, "log"))).toBe(false);
  writeFileSync(join(root, ".office/packages/sample/index.ts"), "edited");
  expect((await failureOf(isolated(deliveredPackages(record, gather)))).message).toContain("delivery missing or changed");
});

test("up refuses unknown options before accessing an installation", async () => {
  expect((await failureOf(isolated(runAppliedUp(root, ["--force"])))).message).toContain("Usage: office up");
});
