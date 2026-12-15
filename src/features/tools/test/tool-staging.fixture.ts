// The office and fake mise the tool-staging test files share: each file calls stagingOffice() once,
// at the top level, so each of its tests gets its own office folder.
import { beforeEach, expect } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, readlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Effect } from "effect";

import { machineFixture } from "../../../../test/support/machine.fixture.ts";
import type { UnitPackage } from "../../../../test/support/typed-unit.ts";
import { readUnit, unitPackage, writeToolUnit } from "../../../../test/support/typed-unit.ts";
import { applyTools } from "../apply.ts";
import { activeRecord, currentLink, readRecord, resolveIn } from "../../../../packages/tools/applied.ts";
import { toolsState } from "../applied.ts";
import type { Isolation, MiseOperations } from "../mise/mise.ts";
import { fakeMise as fakeMemory, fixtureRegistry, isolationOf, miseFailure } from "../../../../test/support/mise.ts";
import { grantConsent } from "../../machine/record.ts";
import type { LockedTool } from "../../../lock-schema.ts";
import { applyOfficeTools, settingsSchema, builtinTools, officeTools, sharedToolsLock } from "../../../../test/support/test-package.ts";
import { editLock } from "../../../versions.ts";
import { run } from "../../../../test/support/effect.ts";

export let dir: string;

export let office: string;

export function stagingOffice(): void {
  const fixture = machineFixture();
  beforeEach(() => {
    ({ dir, office } = fixture);
  });
}

export const openspec = "npm:@fission-ai/openspec";
export const sha = (text: string) => `sha256:${createHash("sha256").update(text).digest("hex")}`;
export const script = (tool: string, version: string) => `#!/bin/sh\necho ${tool} ${version}\n`;

export function write(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

export function toolPackage(name: string, body: string, settings = "", prelude = 'import { tools } from "@office/core/tools/handles";'): void {
  unitPackage(office, name, `{${settings ? `settings:${settings},` : ""}setup: ctx => ${body}}`, prelude, ["tools", "mise-integration"]);
}

export function requires(name: string, tool: string, minimum: string, bin: string): void {
  toolPackage(name, `tools.require(ctx,{name:${JSON.stringify(tool)},minimum:${JSON.stringify(minimum)},bin:${JSON.stringify(bin)}})`);
}

// Well before any age the tests use.
export const old = "2026-01-01T00:00:00Z";

/** A package that provides `tool` with its own task `stage`, listing `listed` versions (published `published`) with the digest of what the fake task stages. */
export function provides(name: string, tool: string, version: string, listed: ReadonlyArray<string>, published: Record<string, string | undefined> = {}): void {
  // JSON leaves out a publication time given as undefined.
  const bin = tool.split("/").at(-1) ?? tool;
  const releases = listed.map(release => ({ version: release, published: release in published ? published[release] : old, digests: { [bin]: sha(script(tool, release)) } }));

  write(join(office, `packages/${name}/mise.toml`), '[tasks.stage]\nrun = "true"\n');

  toolPackage(name, `tools.provide(ctx,{name:${JSON.stringify(tool)},versionSetting:"version",install:mise.task("stage"),releases:function(){if (this !== undefined) throw Error("unexpected receiver"); return ${JSON.stringify(releases)}},bin:${JSON.stringify(bin)}})`, settingsSchema({ version }), 'import { tools } from "@office/core/tools/handles";\nimport { mise } from "@office/core/mise-integration/handles";');
}

export function select(...packages: Array<UnitPackage>): void {
  writeToolUnit(office, { packages });
}

/** An office selecting no package yet, with the office package's tools recorded and applied and consent to manage the machine; only handle resolution needs sync to publish tools.json. */
export async function seeded({ bunReady = false } = {}): Promise<void> {
  mkdirSync(join(office, "packages"), { recursive: true });
  select();
  write(join(office, "office.lock"), sharedToolsLock("  core:bun: { version: 1.4.4 }"));
  const { office: config } = await readUnit(office);
  await applyOfficeTools(config.state, bunReady ? builtinTools.filter(tool => tool.tool === "core:bun") : []);
  await run(grantConsent(config, ""));
}

export function lock(tools: Record<string, LockedTool>, { withoutBun = false } = {}): Promise<void> {
  return run(editLock(office, sections => {
    // The office package's own tools stay recorded beside the ones the test sets.
    const kept: Array<[string, LockedTool]> = officeTools.map(({ tool, version }) => [tool, sections.tools.get(tool) ?? { version }]);

    if (!withoutBun) {
      kept.push(["core:bun", { version: "1.4.4" }]);
    }
    sections.tools = new Map([...kept, ...Object.entries(tools)]);
  }));
}

function installFolder(isolation: Isolation, spec: string): string {
  const at = spec.lastIndexOf("@");

  return join(isolation.data ?? "", "installs", spec.slice(0, at).replaceAll(/\W+/g, "-"), spec.slice(at + 1));
}

const writeExecutable = (path: string, text: string) => Effect.sync(() => {
  write(path, text);
  chmodSync(path, 0o755);
});

/**
 * A fake mise for staging. `installExact` puts the tool's executable in the install's own data
 * folder, or fails as mise does for a tool in `broken`, with that error. `runTask` runs the calling
 * package's fake task: it writes the tool's script into the staging folder (altered for a tool in
 * `wrong`), or fails for a tool in `failing`. `answers` replace any operation.
 */
export function fakeMise({ broken = {}, failing = [], foreign = false, wrong = [] }: { broken?: Record<string, string>; failing?: ReadonlyArray<string>; foreign?: boolean; wrong?: ReadonlyArray<string> } = {}, answers: Partial<MiseOperations> = {}) {
  return fakeMemory({}, {
    installExact: (_program, isolation, tool, version) => tool in broken
      ? Effect.fail(miseFailure(`mise ERROR Failed to install ${tool}@${version}: ${broken[tool]}\nmise ERROR Run with --verbose or MISE_VERBOSE=1 for more information`))
      : writeExecutable(join(installFolder(isolation, `${tool}@${version}`), "bin", tool.split(/[:/]/).at(-1) ?? tool), script(tool, version)),
    where: (_program, isolation, spec) => Effect.succeed(installFolder(isolation, spec)),
    // The install exposes whichever executable is asked for.
    toolExecutable: (_program, isolation, spec, name) => Effect.gen(function* () {
      const path = join(installFolder(isolation, spec), "bin", name);

      if (!existsSync(path)) {
        yield* writeExecutable(path, script(spec, name));
      }

      return path;
    }),
    taskSource: (_program, isolation) => Effect.succeed(foreign ? join(office, "mise.toml") : join(isolation.dir, "mise.toml")),
    runTask: (_program, isolation, task) => Effect.gen(function* () {
      const { OFFICE_TOOL_NAME: tool = "", OFFICE_TOOL_VERSION: version = "", OFFICE_STAGE_DIR: stage = "" } = isolation.variables ?? {};

      if (failing.includes(tool)) {
        return yield* miseFailure(`task ${task} failed`);
      }
      yield* writeExecutable(join(stage, tool.split("/").at(-1) ?? ""), `${script(tool, version)}${wrong.includes(tool) ? "echo altered\n" : ""}`);
    }),
    ...answers,
  });
}

/** The registry the staging tests read: the fixture's, without asking mise. */
export const registry = Effect.succeed(new Map(Object.entries(fixtureRegistry)));

/** The installs a fake mise made, each with its isolation and the tool and version it installed. */
export function installsOf(mise: ReturnType<typeof fakeMise>) {
  return mise.asked("installExact").map(call => ({ isolation: isolationOf(call), program: call.args[0], tool: call.args[2], version: call.args[3] }));
}

export async function apply(mise: ReturnType<typeof fakeMise>, upgrade = false) {
  const { office: config, gather: gathered } = await readUnit(office);

  expect(gathered.problems).toEqual([]);

  return run(applyTools(config, gathered.packages, { mise: { argv: ["sfw", "mise"] }, registry, upgrade }).pipe(Effect.provide(mise.layer)));
}

/** What activation owns: the applied record and the generation the current link names. */
export async function active() {
  const tools = toolsState({ state: join(dir, "state") });

  return { record: existsSync(activeRecord(tools)) ? readFileSync(activeRecord(tools), "utf8") : undefined, projection: existsSync(currentLink(tools)) ? join(tools, readlinkSync(currentLink(tools))) : undefined };
}

/** What `bin` of `name` resolves to for a consumer needing `minimum`. */
export async function resolved(name: string, bin: string, minimum: string) {
  const tools = toolsState({ state: join(dir, "state") });

  return run(readRecord(tools).pipe(Effect.flatMap(record => resolveIn(record, { name, minimum, bin }, tools))));
}

/** What a managed tool's identity is once staged by the fake: its executable's name and SHA-256. */
export const measured = (tool: string, version: string, bin = tool.split(/[:/]/).at(-1) ?? tool) => `${bin} ${sha(script(tool, version))}`;
