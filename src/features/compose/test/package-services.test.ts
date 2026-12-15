import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { parse } from "yaml";

import { compose, composeFiles, deliveredPackages } from "../../../commands/compose.ts";
import type { DesiredProject } from "../../../desired.ts";
import { serviceFiles, composeProblems, planServices, settingsEnv as composeVariables } from "../services.ts";
import { generatedPath, preparePackageServices } from "../package-services.ts";
import { get } from "../../../../packages/secrets/commands.ts";
import { replayProject } from "../../../typed-publication/replay.ts";
import { machineData } from "../../../office.ts";
import { EffectSettings, parseManifest } from "../../../loader/sources/manifest-schema.ts";
import { Effect, Result, Schema } from "effect";
import { failureOf, run } from "../../../../test/support/effect.ts";
import { readUnit, syncUnit, unitMise, unitPackage, unitProject, writeUnit } from "../../../../test/support/typed-unit.ts";

const refuse = () => Effect.die("not in these tests");

/** What `office secrets get <name> <key>` writes, with the declarations of this selection. */
const packageSecret = ({ office, gather: { entries } }: DesiredProject, name: string, key: string) => Effect.gen(function* () {
  const result = yield* get.result!({ office: { dir: office.dir, name: office.name, launcher: "office" }, machineData: machineData(office, "secrets"), entries, settings: { entries: [] }, selected: new Set<string>(), args: [name, key], updateExcluded: refuse });

  return typeof result === "string" ? result : result.exact;
});

const applyServices = ({ office, gather }: Pick<DesiredProject, "office" | "gather">, upgrade = false) =>
  run(preparePackageServices(office, upgrade, gather).pipe(Effect.flatMap(services => services.apply)));

const rejected = (root: string) => failureOf(unitProject(root).pipe(Effect.provide(unitMise(root))));

async function publish(root: string) {
  await syncUnit(root);
  const project = await readUnit(root);
  const { record, gather } = await run(replayProject(project.installation, "up").pipe(Effect.provide(unitMise(root))));
  return { office: record.office, gather: await run(deliveredPackages(record, gather)) };
}

let dir: string;
let cache: string | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "office-package-services-"));
  cache = process.env.XDG_CACHE_HOME;
  process.env.XDG_CACHE_HOME = join(dir, "cache");
});

afterEach(() => {
  if (cache === undefined) {
    delete process.env.XDG_CACHE_HOME;
  } else {
    process.env.XDG_CACHE_HOME = cache;
  }

  rmSync(dir, { recursive: true, force: true });
});

function write(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

test("a package's compose file may name only its own resources and publish only on 127.0.0.1", () => {
  const valid = `services:
  doop:
    build: .
    ports:
      - "127.0.0.1:\${DOOP_PORT:-3000}:3000"
      - target: 80
        host_ip: 127.0.0.1
        published: 8080
    expose: ["5432"]
  doop-db:
    image: postgres
volumes:
  doop-data:
`;

  expect(composeProblems("doop", valid)).toEqual([]);

  const invalid = `services:
  opencode:
    image: x
  doop:
    ports: ["8080:80", 3000, { target: 80 }]
  doop-host:
    network_mode: host
volumes:
  data:
networks:
  doopnet:
`;

  expect(composeProblems("doop", invalid)).toEqual([
    "services.opencode: must be named doop or doop-*",
    "volumes.data: must be named doop or doop-*",
    "networks.doopnet: must be named doop or doop-*",
    'services.doop.ports[0]: must bind 127.0.0.1, such as "127.0.0.1:8080:80" or host_ip: 127.0.0.1',
    'services.doop.ports[1]: must bind 127.0.0.1, such as "127.0.0.1:8080:80" or host_ip: 127.0.0.1',
    'services.doop.ports[2]: must bind 127.0.0.1, such as "127.0.0.1:8080:80" or host_ip: 127.0.0.1',
    "services.doop-host: network_mode host would publish every port beyond 127.0.0.1",
  ]);

  expect(composeProblems("opencode", "services:\n  opencode-x:\n    image: x\n")).toEqual(["opencode is one of the office's own services, so a package with that namespace can't have a compose.yaml"]);
});

test("a package's secrets carry its namespace, its name by default, and don't take a setting's variable", () => {
  const settings = new EffectSettings(Schema.Struct({ url: Schema.String.pipe(Schema.withDecodingDefaultKey(Effect.succeed("x"))) }));
  const manifest = (name: string, head: string, secrets: string) => parseManifest(name, { ...parse(`${head}secrets:\n${secrets}`), settings });
  const prefixError = Result.fail(["secrets: each name must start with the package's namespace (its name unless it sets namespace:) in capitals and _ for -, such as DOOP_"]);

  expect(manifest("my-pkg", "", "  MY_PKG_KEY:\n    generate: hex\n    bytes: 32\n")).toMatchObject(Result.succeed({ namespace: "my-pkg" }));
  expect(manifest("my-pkg", "", "  KEY:\n    generate: hex\n    bytes: 32\n")).toEqual(prefixError);
  expect(manifest("my-pkg", "", "  MY_PKG_URL:\n    generate: hex\n    bytes: 32\n")).toEqual(Result.fail(["secrets: MY_PKG_URL is also the variable of the setting url"]));

  expect(manifest("design", "namespace: doop\n", "  DOOP_KEY:\n    generate: hex\n    bytes: 32\n")).toMatchObject(Result.succeed({ namespace: "doop" }));
  expect(manifest("design", "namespace: doop\n", "  DESIGN_KEY:\n    generate: hex\n    bytes: 32\n")).toEqual(prefixError);
  expect(manifest("design", "namespace: doop\n", "  DOOP_URL:\n    generate: hex\n    bytes: 32\n")).toEqual(Result.fail(["secrets: DOOP_URL is also the variable of the setting url"]));
});

test("a namespaced package's services and settings follow its namespace, and two packages can't claim one", async () => {
  const office = join(dir, "office");

  const canvas = { name: "canvas", settings: { url: "https://example.com" } };
  writeUnit(office, { packages: [canvas] });
  unitPackage(office, "canvas", '{ namespace: "doop", settings: Schema.Struct({ url: Schema.String }) }');
  write(join(office, "packages/canvas/compose.yaml"), "services:\n  design:\n    image: busybox\n");
  expect((await rejected(office)).message).toContain("canvas/compose.yaml: services.design: must be named doop or doop-*");

  write(join(office, "packages/canvas/compose.yaml"), "services:\n  doop:\n    image: busybox\n  doop-db:\n    image: postgres\n");
  await applyServices(await readUnit(office));
  expect(readFileSync(join(dir, "state/packages/canvas/settings.env"), "utf8")).toBe("DOOP_URL='https://example.com'\n");

  writeUnit(office, { packages: [canvas, "doop"] });
  unitPackage(office, "doop", "{}");
  expect((await rejected(office)).message).toContain("namespace doop claimed by canvas and doop");
});

test("a package without services gets declared secrets on up, and get reveals only current declarations", async () => {
  const root = join(dir, "office");
  writeUnit(root, { packages: ["notes", "plain"] });
  unitPackage(root, "notes", '{ secrets: { NOTES_KEY: { generate: "hex", bytes: 32 } } }');
  unitPackage(root, "plain", "{}");
  const project = await readUnit(root);
  const { office } = project;

  expect((await failureOf(packageSecret(project, "notes", "NOTES_KEY"))).message).toContain("run office up");
  await applyServices(project);
  const key = await run(packageSecret(project, "notes", "NOTES_KEY"));

  expect(key).toMatch(/^[0-9a-f]{64}$/);
  expect(readFileSync(join(office.state, "data/secrets/generated/notes.env"), "utf8")).toBe(`NOTES_KEY=${key}\n`);
  expect(existsSync(generatedPath(office, "plain"))).toBe(false);
  expect(existsSync(join(office.state, "packages/notes/include.yaml"))).toBe(false);
  await applyServices(project);
  expect(await run(packageSecret(project, "notes", "NOTES_KEY"))).toBe(key);
  unitPackage(root, "notes", "{}");
  expect((await failureOf(packageSecret(await readUnit(root), "notes", "NOTES_KEY"))).message).toContain("declares");
});

test.skipIf(Bun.which("docker") === null)("Compose resolves owner and package paths separately and uses applied settings despite conflicting env values", async () => {
  const office = join(dir, "office");
  const before = process.env.CANVAS_PORT;

  writeUnit(office, { packages: ["store", { name: "canvas", settings: { port: 43_219, title: "Cost = lunch" } }] });
  unitPackage(office, "canvas", "{ settings: Schema.Struct({ port: Schema.Int, title: Schema.String }) }");
  unitPackage(office, "store", "{}");
  write(join(office, "packages/store/compose.yaml"), 'services: {store: {image: redis, restart: always, volumes: ["store-data:/data"]}}\nvolumes: {store-data: null}\n');
  write(join(office, "packages/canvas/compose.yaml"), 'services:\n  canvas:\n    depends_on: [store]\n    image: busybox\n    build: ./app\n    environment:\n      TITLE: ${CANVAS_TITLE}\n    ports: ["127.0.0.1:${CANVAS_PORT}:${CANVAS_PORT}"]\n');
  write(join(office, "compose.yaml"), 'services: {local: {build: ./app}, store: {restart: "no"}}\n');
  write(join(office, "packages/canvas/.env"), "CANVAS_PORT=11111\n");

  const project = await readUnit(office);
  await applyServices(project);
  process.env.CANVAS_PORT = "22222";

  try {
    const config = JSON.parse(await run(compose(project.office, ["config", "--format", "json"], { capture: true })));

    expect(config.services.canvas.depends_on.store.condition).toBe("service_started");
    expect(config.services.store.restart).toBe("no");
    expect(config.volumes["store-data"].name).toBe("office-t_store-data");
    expect(config.services.local.build.context).toBe(join(office, "app"));
    expect(config.services.canvas.build.context).toBe(join(office, "packages/canvas/app"));
    expect(config.services.canvas.ports).toEqual([{ mode: "ingress", host_ip: "127.0.0.1", target: 43_219, published: "43219", protocol: "tcp" }]);
    expect(config.services.canvas.environment.TITLE).toBe("Cost = lunch");
  } finally {
    if (before === undefined) {
      delete process.env.CANVAS_PORT;
    } else {
      process.env.CANVAS_PORT = before;
    }
  }
});

test("a new package applies at once, a changed file waits for --upgrade, and a removed package stops without it", () => {
  const listed = new Set(["new", "changed", "same", "broken", "dropped-file"]);

  const current = new Map<string, string | undefined>([
    ["new", "a"],
    ["changed", "b2"],
    ["same", "c"],
    ["dropped-file", undefined],
  ]);

  // "broken" is listed but can't be read, so it keeps its copy; "gone" left the selection.
  const applied = new Map([
    ["changed", "b1"],
    ["same", "c"],
    ["broken", "d"],
    ["dropped-file", "e"],
    ["gone", "f"],
  ]);

  expect(planServices(current, applied, listed, false)).toEqual({
    apply: [
      { name: "gone", from: "f", to: undefined },
      { name: "new", from: undefined, to: "a" },
    ],
    pending: ["changed", "dropped-file"],
  });

  expect(planServices(current, applied, listed, true).apply.map((change) => change.name)).toEqual(["changed", "dropped-file", "gone", "new"]);
});

test("office up runs the applied copy through an include in the package's folder, before the office's own file", async () => {
  const office = join(dir, "office");
  const services = "services:\n  demo:\n    image: busybox\nvolumes:\n  demo-data:\n";

  writeUnit(office, { packages: ["zeta", { name: "demo", settings: { url: "https://example.com" } }] });
  write(join(office, "compose.yaml"), "services: {}\n");

  for (const name of ["demo", "zeta"]) {
    write(join(office, `packages/${name}/compose.yaml`), services.replaceAll("demo", name));
  }

  unitPackage(office, "demo", '{ settings: Schema.Struct({ url: Schema.String }), secrets: { DEMO_KEY: { generate: "hex", bytes: 16 } } }');
  unitPackage(office, "zeta", "{}");

  const { office: loaded, gather } = await publish(office);
  const first = await run(preparePackageServices(loaded, false, gather));

  expect(first.upgraded).toEqual([]);
  await run(first.apply);

  const state = join(dir, "state/packages");
  const include = parse(readFileSync(join(state, "demo/include.yaml"), "utf8"));

  expect(include).toEqual({ include: [{ path: join(state, "demo/compose.yaml"), project_directory: join(office, ".office/packages/demo"), env_file: [join(dir, "state/data/secrets/generated/demo.env"), join(state, "demo/settings.env"), join(state, "demo/secret-files.env")] }] });
  expect(readFileSync(join(state, "demo/settings.env"), "utf8")).toBe("DEMO_URL='https://example.com'\n");
  expect(statSync(state).mode & 0o777).toBe(0o700);

  const files = await run(composeFiles(loaded, await run(serviceFiles(loaded))));

  expect(files).toEqual([join(state, "demo/include.yaml"), join(state, "zeta/include.yaml"), join(office, "compose.yaml")]);

  // A change waits: the applied copy stays until --upgrade, which names what to back up.
  write(join(office, "packages/demo/compose.yaml"), `${services}# changed\n`);
  const changed = await publish(office);
  await applyServices(changed);
  expect(readFileSync(join(state, "demo/compose.yaml"), "utf8")).toBe(services);

  const upgrade = await run(preparePackageServices(changed.office, true, changed.gather));

  expect(upgrade.upgraded).toEqual([{ name: "demo", services: ["demo"], volumes: ["office-t_demo-data"] }]);
  await run(upgrade.apply);
  expect(readFileSync(join(state, "demo/compose.yaml"), "utf8")).toBe(`${services}# changed\n`);

  // A still-selected package with an unreadable definition is not a service removal.
  unitPackage(office, "demo", '{ settings: Schema.Struct({ url: Schema.Int }) }');
  rmSync(join(office, "packages/demo/compose.yaml"));
  expect((await rejected(office)).message).toContain("url");
  expect(readFileSync(join(state, "demo/compose.yaml"), "utf8")).toBe(`${services}# changed\n`);
  expect(readFileSync(join(state, "demo/settings.env"), "utf8")).toBe("DEMO_URL='https://example.com'\n");

  expect(readFileSync(generatedPath(loaded, "demo"), "utf8")).toMatch(/^DEMO_KEY=[0-9a-f]{32}\n$/);
});

const defaulted = (schema: string, value: unknown) => `${schema}.pipe(Schema.withDecodingDefaultKey(Effect.succeed(${JSON.stringify(value)})))`;

test("a schema's top-level text, numbers and booleans reach the compose file as variables; lists, objects and null don't", async () => {
  const office = join(dir, "office");

  const schema = `Schema.Struct({
    port: ${defaulted("Schema.Int", 4566)}, on: ${defaulted("Schema.Boolean", true)}, title: ${defaulted("Schema.String", "a = b")},
    tags: ${defaulted("Schema.Array(Schema.String)", ["x"])}, limits: ${defaulted("Schema.Struct({ cpu: Schema.Number })", { cpu: 1 })}, none: ${defaulted("Schema.Null", null)},
  })`;

  writeUnit(office, { packages: [{ name: "floci-box", settings: { port: 4600 } }] });
  unitPackage(office, "floci-box", `{ settings: ${schema} }`);
  write(join(office, "packages/floci-box/compose.yaml"), 'services:\n  floci-box:\n    image: busybox\n    ports: ["127.0.0.1:${FLOCI_BOX_PORT}:${FLOCI_BOX_PORT}"]\n');
  await applyServices(await readUnit(office));
  // Compose reads the package's variables from this file: the selected port, not the default.
  expect(readFileSync(join(dir, "state/packages/floci-box/settings.env"), "utf8")).toBe("FLOCI_BOX_PORT='4600'\nFLOCI_BOX_ON='true'\nFLOCI_BOX_TITLE='a = b'\n");
});

const variableSource = (settings: Record<string, string>) => ({ name: "demo", namespace: "my-ns", dir, settings });

test("a variable's name is the namespace and setting in capitals; a single quote or a line feed can't reach the compose file", () => {
  expect(Result.getOrThrow(composeVariables(variableSource({ "dash-name.v": "y" })))).toBe("MY_NS_DASH_NAME_V='y'\n");

  for (const value of ["can't", "two\nlines"]) {
    expect(composeVariables(variableSource({ title: value }))).toEqual(Result.fail("package demo: setting title holds a quote or a line break, which can't reach its compose file"));
  }

  // Unchanged: the check is for what a single-quoted value can't hold.
  expect(Result.getOrThrow(composeVariables(variableSource({ title: 'say "hi"\r' })))).toBe(`MY_NS_TITLE='say "hi"\r'\n`);
});

test("compose omits the server URL when the office has no server", async () => {
  const office = join(dir, "office");
  const bin = join(dir, "bin");
  writeUnit(office);
  write(join(office, "compose.yaml"), "services: {}\n");
  write(join(bin, "docker"), '#!/bin/sh\nprintf "%s\\n" "${OFFICE_OPENCODE_URL-unset}" >> "$OFFICE_DIR/compose-env"\nprintf "%s" "${OFFICE_OPENCODE_URL-unset}"\n');
  const { chmodSync } = await import("node:fs");
  chmodSync(join(bin, "docker"), 0o755);
  const path = process.env.PATH;
  const oldUrl = process.env.OFFICE_OPENCODE_URL;
  process.env.OFFICE_OPENCODE_URL = "http://stale.example:4096";
  process.env.PATH = `${bin}:${path ?? ""}`;
  try {
    const { office: loaded } = await readUnit(office);

    expect(await run(compose(loaded, ["ps"], { capture: true }))).toBe("unset");
    await run(compose(loaded, ["ps"]));
    expect(readFileSync(join(office, "compose-env"), "utf8")).toBe("unset\nunset\n");

    writeUnit(office, { standard: { opencode: { server: { url: "http://127.0.0.1:4096" } } } });
    expect(await run(compose((await readUnit(office)).office, ["ps"], { capture: true }))).toBe("http://host.docker.internal:4096");
  } finally {
    if (path === undefined) {
      delete process.env.PATH;
    } else {
      process.env.PATH = path;
    }
    if (oldUrl === undefined) {
      delete process.env.OFFICE_OPENCODE_URL;
    } else {
      process.env.OFFICE_OPENCODE_URL = oldUrl;
    }
  }
});
