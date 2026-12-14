import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { readUnit, syncUnit, writeUnit } from "../../../../test/support/typed-unit.ts";
import { applyTools } from "../apply.ts";
import { reconcileTools } from "../host.ts";
import { Effect } from "effect";
import { activeRecord, AppliedToolsError, currentLink, resolveTool } from "../../../../packages/tools/applied.ts";
import { projectionPath, toolsState } from "../applied.ts";
import { pin } from "../../../commands/pin.ts";
import { active, apply, dir, fakeMise, installsOf, lock, measured, office, openspec, provides, registry, requires, resolved, script, seeded, select, sha, stagingOffice, write } from "./tool-staging.fixture.ts";
import { fakeMise as fakeMemory, isolationOf, pinnedWorld } from "../../../../test/support/mise.ts";
import { run } from "../../../../test/support/effect.ts";

stagingOffice();

// Run synchronously, as a plugin's transform runs it: resolving needs no services and never waits.
const resolveBun = (minimum = "1.4.4") => Effect.runSync(resolveTool(office, { name: "bun", minimum, bin: "bun" }));

test("plain apply installs what is missing, verified against office.lock, and a handle resolves only once it is active; a repeat stages nothing", async () => {
  await seeded();
  requires("alpha", "core:bun", "1.4.4", "bun");
  requires("beta", openspec, "2.1.0", "openspec");
  select("alpha", "beta");
  await lock({ "core:bun": { version: "1.4.4" }, [openspec]: { version: "2.1.1" } });
  const config = (await readUnit(office)).office;

  expect(await resolved("core:bun", "bun", "1.4.4")).toEqual({ status: "missing" });

  const mise = fakeMise();
  const first = await apply(mise);

  // Each tool's identity is what was staged: its executable's SHA-256.
  expect(first).toEqual({ failures: [], lines: [`installed tool core:bun 1.4.4: ${measured("core:bun", "1.4.4")}`, `installed tool ${openspec} 2.1.1: ${measured(openspec, "2.1.1")}`] });
  // The exact version from an isolated folder, as mise installs and verifies it, with no lock or check office adds; the npm tool with pnpm.
  const installs = installsOf(mise);

  // Each installs fresh, into a new data folder of its own, with a throwaway package store.
  expect(installs.map(({ isolation, tool, version }) => [tool, version, isolation.variables?.MISE_LOCKED, isolation.variables?.MISE_NPM_PACKAGE_MANAGER, isolation.variables?.pnpm_config_minimum_release_age])).toEqual([["core:bun", "1.4.4", undefined, undefined, "4320"], [openspec, "2.1.1", undefined, "pnpm", "4320"]]);
  expect(installs.map(({ isolation }) => isolation.data)).toEqual([expect.stringMatching(new RegExp(`^${join(dir, "state/tools/managed/core%3Abun/1.4.4-")}`.replaceAll(".", String.raw`\.`))), expect.stringMatching(new RegExp(`^${join(dir, "state/tools/managed/npm%3A%40fission-ai%2Fopenspec/2.1.1-")}`.replaceAll(".", String.raw`\.`)))]);
  expect(installs.every(({ isolation }) => isolation.variables?.pnpm_config_store_dir?.startsWith(isolation.root))).toBe(true);
  expect(installs.every(({ isolation, program }) => JSON.stringify(program) === JSON.stringify({ argv: ["sfw", "mise"] }) && !isolation.dir.startsWith(office) && isolation.trusted === isolation.dir && dirname(isolation.dir) === isolation.root && isolation.ceiling === undefined)).toBe(true);

  const ready = await resolved("core:bun", "bun", "1.4.4");

  expect(ready).toMatchObject({ status: "ready", version: "1.4.4", identity: measured("core:bun", "1.4.4") });
  expect(realpathSync(join(projectionPath(config), "bun"))).toBe(realpathSync(ready.status === "ready" ? ready.path : ""));
  expect(readlinkSync(join(projectionPath(config), "openspec"))).toEndWith("/2.1.1/bin/openspec");

  const repeat = fakeMise();
  const before = await active();

  expect(await apply(repeat)).toEqual({ lines: [], failures: [] });
  expect(repeat.calls).toEqual([]);
  expect(await active()).toEqual(before);
});

test("a provider's task must be its own package's, and it runs behind the firewall with the applied tools first on PATH", async () => {
  await seeded({ bunReady: true });
  // Only the office package's tools are active, as the fixture applied them.
  const fixture = await active();
  provides("alpha", "widget", "1.0.0", ["1.0.0"]);
  select("alpha");
  write(join(office, "mise.toml"), '[tasks.stage]\nrun = "true"\n');

  const foreign = await apply(fakeMise({ foreign: true }));

  expect(foreign.failures[0]).toBe(`tool widget@1.0.0: task stage isn't its package's own (mise finds it in ${realpathSync(join(office, "mise.toml"))}, not under ${realpathSync(join(office, "packages/alpha"))})`);
  expect(await active()).toEqual(fixture);

  const mise = fakeMise();

  expect((await apply(mise)).failures).toEqual([]);
  expect(mise.calls.map(call => [call.operation, call.args[2]])).toEqual([["taskSource", "stage"], ["runTask", "stage"]]);
  expect(isolationOf(mise.calls.at(-1) ?? { operation: "runTask", args: [] }).path).toEqual([join(dir, "state/tools/current/bin")]);
});

test("a handle resolves through the office's tools as sync located them: an alias its consumer used, and a raised minimum as pending whatever else is on PATH", async () => {
  await seeded();
  requires("alpha", "bun", "1.4.4", "bun");
  select("alpha");
  await syncUnit(office);
  await lock({ "core:bun": { version: "1.4.4" } });
  const config = (await readUnit(office)).office;

  expect(resolveBun()).toEqual({ status: "missing" });
  expect((await apply(fakeMise())).failures).toEqual([]);
  expect(resolveBun()).toMatchObject({ status: "ready", version: "1.4.4", path: expect.stringContaining(join(dir, "state/tools/managed/")) });

  // A working bun on PATH doesn't satisfy a consumer that needs more than the applied one.
  const ambient = join(dir, "ambient/bun");

  write(ambient, "#!/bin/sh\necho 9.9.9\n");
  chmodSync(ambient, 0o755);
  const path = process.env.PATH;

  process.env.PATH = `${dirname(ambient)}:${path}`;

  try {
    expect(resolveBun("1.4.5")).toEqual({ status: "upgrade-pending", version: "1.4.4" });
  } finally {
    process.env.PATH = path;
  }

  // Sync tells scripts where the tools are.
  expect(JSON.parse(readFileSync(join(office, ".office/runtime/tools.json"), "utf8"))).toEqual({ mode: "host", tools: toolsState(config) });
});

test("an applied executable that changed, went missing or resolves outside the tools folder is drift: never ready, never replaced by up, with its activated identity and no copy on PATH in its place", async () => {
  await seeded();
  requires("alpha", "bun", "1.4.4", "bun");
  select("alpha");
  await syncUnit(office);
  await lock({ "core:bun": { version: "1.4.4" } });
  expect((await apply(fakeMise())).failures).toEqual([]);
  const ready = resolveBun();

  if (ready.status !== "ready") {
    throw new Error(`bun isn't ready: ${ready.status}`);
  }
  const { path, identity } = ready;
  const tools = toolsState((await readUnit(office)).office);
  const recorded = sha(script("core:bun", "1.4.4"));
  const fixed = await active();
  const ambient = join(dir, "ambient/bun");

  write(ambient, "#!/bin/sh\necho 1.4.4\n");
  chmodSync(ambient, 0o755);
  const saved = process.env.PATH;

  process.env.PATH = `${dirname(ambient)}:${saved}`;

  try {
    // Changed bytes.
    write(path, "#!/bin/sh\necho tampered\n");
    const changed = `tool core:bun 1.4.4: its applied executable bun at ${path} is ${sha("#!/bin/sh\necho tampered\n")}, not the ${recorded} office activated; office neither runs a changed tool nor substitutes another copy: restore the file, or move the office's tools folder ${tools} aside for office up to install afresh`;

    expect(resolveBun()).toEqual({ status: "drifted", version: "1.4.4", identity, message: changed });
    const mise = fakeMise();

    expect(await apply(mise)).toEqual({ lines: [], failures: [changed, "no tool was installed or switched"] });
    expect(await apply(mise, true)).toEqual({ lines: [], failures: [changed, "no tool was installed or switched"] });
    expect(mise.calls).toEqual([]);
    expect(await active()).toEqual(fixed);

    // A link to a file outside the tools folder, even one with the activated bytes.
    rmSync(path);
    write(join(dir, "outside/bun"), script("core:bun", "1.4.4"));
    symlinkSync(join(dir, "outside/bun"), path);
    expect(resolveBun()).toMatchObject({ status: "drifted", identity, message: expect.stringContaining(`its applied executable bun at ${path} resolves outside the office's tools folder`) });

    // Missing.
    rmSync(path);
    expect(resolveBun()).toMatchObject({ status: "drifted", identity, message: expect.stringContaining(`its applied executable bun at ${path} is missing`) });
    expect((await apply(fakeMise())).failures).toContain(`tool core:bun 1.4.4: its applied executable bun at ${path} is missing; office neither runs a changed tool nor substitutes another copy: restore the file, or move the office's tools folder ${tools} aside for office up to install afresh`);

    // Restored: ready again, as activated.
    write(path, script("core:bun", "1.4.4"));
    expect(resolveBun()).toEqual(ready);
    expect(await apply(fakeMise())).toEqual({ lines: [], failures: [] });
    expect(await active()).toEqual(fixed);

    // With Socket Firewall off in Standard.tools, up that has nothing to select or stage runs no mise and succeeds.
    writeUnit(office, { packages: ["alpha"], standard: { tools: { sfw: { track: "release", enabled: false } } } });
    const { office: config, gather } = await readUnit(office);
    await run(pin(config));
    const pinned = join(dir, "pinned-mise");

    write(pinned, "");
    const quiet = fakeMemory(pinnedWorld(pinned));

    expect(await run(reconcileTools(config, gather, { upgrade: true }).pipe(Effect.provide(quiet.layer)))).toEqual({ lines: [], failures: [] });
    expect(quiet.calls.map(call => call.operation).filter(operation => !["executable", "version", "registry"].includes(operation))).toEqual([]);
  } finally {
    process.env.PATH = saved;
  }
});

const resolveFailure = () => Effect.runSync(Effect.flip(resolveTool(office, { name: "bun", minimum: "1.4.4", bin: "bun" })));

test("records that aren't the office's fail resolving with AppliedToolsError naming the file, never with an executable", () => {
  const location = join(office, ".office/runtime/tools.json");
  const tools = join(dir, "state/tools");

  write(location, "{");
  expect(resolveFailure()).toEqual(new AppliedToolsError({ path: location, message: `${location} isn't where the office's tools are; run office sync` }));

  write(location, JSON.stringify({ mode: "host", tools }));
  expect(resolveBun()).toEqual({ status: "missing" });

  mkdirSync(currentLink(tools), { recursive: true });
  expect(resolveFailure()).toMatchObject({ path: currentLink(tools), message: `${currentLink(tools)} isn't the link office switches between its tool generations; move it aside` });

  rmSync(currentLink(tools), { recursive: true });
  symlinkSync("generations/1", currentLink(tools));
  write(join(tools, "generations/1/applied.json"), JSON.stringify({ tools: { "core:bun": { version: "1.4.4", names: ["bun"] } }, highest: {} }));
  expect(resolveFailure()).toMatchObject({ path: activeRecord(tools), message: `${activeRecord(tools)} isn't the applied tools record: tool core:bun isn't one` });

  write(join(tools, "generations/1/applied.json"), "not json");
  expect(resolveFailure().message).toBe(`${activeRecord(tools)} isn't the applied tools record: it isn't JSON`);
});

test("a managed install is fresh and contained: mise naming a file outside its new data folder stages nothing", async () => {
  await seeded();
  requires("alpha", "core:bun", "1.4.4", "bun");
  select("alpha");
  await lock({ "core:bun": { version: "1.4.4" } });
  const before = await active();
  const outside = join(dir, "outside/bun");

  write(outside, script("core:bun", "1.4.4"));
  chmodSync(outside, 0o755);
  const mise = fakeMise({}, { toolExecutable: () => Effect.succeed(outside) });
  const { office: config, gather: gathered } = await readUnit(office);
  const result = await run(applyTools(config, gathered.packages, { mise: { argv: ["sfw", "mise"] }, registry, upgrade: false }).pipe(Effect.provide(mise.layer)));
  const [{ isolation }] = installsOf(mise);

  expect(result.failures[0]).toBe(`tool core:bun@1.4.4: mise names ${outside} for executable bun, which isn't inside its fresh install in ${isolation.data}`);
  expect(await active()).toEqual(before);
  // The fresh folder it made is gone with the failed stage.
  expect(existsSync(isolation.data ?? "")).toBe(false);
});

test("a cargo tool builds with the office's own Rust, in a cargo home and build folder of its stage's; an office without Rust fails it before mise runs, saying what to add", async () => {
  await seeded();
  requires("alpha", "cargo:cargo-hello", "1.0.0", "cargo-hello");
  select("alpha");
  await lock({ "cargo:cargo-hello": { version: "1.0.0" } });
  const { office: config, gather: gathered } = await readUnit(office);
  const rust = join(dir, "rust/toolchains/1.100.1/bin");
  const stage = (runtimes: Array<string>, mise: ReturnType<typeof fakeMise>) => run(applyTools(config, gathered.packages, { mise: { argv: ["sfw", "mise"] }, registry, runtimes, upgrade: false }).pipe(Effect.provide(mise.layer)));

  write(join(rust, "cargo"), "#!/bin/sh\n");
  chmodSync(join(rust, "cargo"), 0o755);

  const without = fakeMise();

  expect(await stage([join(dir, "node/bin")], without)).toEqual({ lines: [], failures: ['tool cargo:cargo-hello@1.0.0 builds with cargo, and this office has no Rust installed: add a line rust = "<version>" to machine.mise.toml, install it with mise install rust, then run office up', "nothing was staged or switched"] });
  expect(without.work()).toEqual([]);

  const mise = fakeMise();

  expect((await stage([rust], mise)).failures).toEqual([]);
  const [{ isolation }] = installsOf(mise);

  expect(isolation.runtimes).toEqual([rust]);
  expect([isolation.variables?.CARGO_HOME, isolation.variables?.CARGO_TARGET_DIR]).toEqual([join(isolation.root, "cargo-home"), join(isolation.root, "cargo-target")]);
});

test("activation switches one link: the record and PATH name the same generation, and a link office doesn't own stops it", async () => {
  await seeded();
  requires("alpha", "core:bun", "1.4.4", "bun");
  select("alpha");
  await lock({ "core:bun": { version: "1.4.4" } });
  const tools = toolsState((await readUnit(office)).office);
  const fixture = await active();

  expect((await apply(fakeMise())).failures).toEqual([]);
  const generation = realpathSync(currentLink(tools));

  expect(dirname(realpathSync(activeRecord(tools)))).toBe(generation);
  expect(realpathSync(projectionPath((await readUnit(office)).office))).toBe(join(generation, "bin"));
  // The generation replaced is removed; nothing else in the tools folder is.
  expect(existsSync(fixture.projection ?? "")).toBe(false);
  expect(existsSync(join(tools, "fixture"))).toBe(true);

  // A current that isn't office's link is refused before anything stages or a generation is made.
  rmSync(currentLink(tools));
  mkdirSync(currentLink(tools));
  requires("beta", "aqua:sharkdp/bat", "0.26.1", "bat");
  select("alpha", "beta");
  await lock({ "core:bun": { version: "1.4.4" }, "aqua:sharkdp/bat": { version: "0.26.1" } });
  const generations = readdirSync(join(tools, "generations"));
  const refused = fakeMise();

  expect(apply(refused)).rejects.toThrow(`${currentLink(tools)} isn't the link office switches between its tool generations; move it aside`);
  expect(refused.calls).toEqual([]);
  expect(readdirSync(join(tools, "generations"))).toEqual(generations);
});
