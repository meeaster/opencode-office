// The office and fake mise the tool-staging test files share: each file calls stagingOffice() once,
// at the top level, so each of its tests gets its own office folder.
import { afterEach, beforeEach, expect } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Effect, Schema } from "effect";

import { applyTools, liveReleases } from "../apply.ts";
import { activeRecord, currentLink, readRecord, resolveIn } from "../../../../packages/tools/applied.ts";
import { toolsState } from "../applied.ts";
import type { Run } from "../selection.ts";
import { gatherPackages } from "../../../gather.ts";
import { grantConsent } from "../../machine/record.ts";
import type { LockedTool } from "../../../lock-schema.ts";
import { applyOfficeTools, definitionText, settingsSchema, officeTools, sharedToolsLock, writePackage } from "../../../../test/support/test-package.ts";
import { editLock } from "../../../versions.ts";
import { run } from "../../../../test/support/effect.ts";
import { readOffice } from "../../../../test/support/office.ts";

export let dir: string;

export let office: string;

export function stagingOffice(): void {
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "office-tool-staging-"));
    office = join(dir, "office");
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });
}

export const openspec = "npm:@fission-ai/openspec";
export const sha = (text: string) => `sha256:${createHash("sha256").update(text).digest("hex")}`;
export const script = (tool: string, version: string) => `#!/bin/sh\necho ${tool} ${version}\n`;

export function write(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

export function toolPackage(name: string, body: string, settings = "", prelude = 'import { tools } from "@office/tools";'): void {
  writePackage(join(office, `packages/${name}/office.ts`), definitionText(`{${settings ? `settings:${settings},` : ""}setup: ctx => ${body}}`, prelude), { dependencies: ["tools", "mise-integration"] });
}

export function requires(name: string, tool: string, minimum: string, bin: string): void {
  toolPackage(name, `tools.require(ctx,{name:${JSON.stringify(tool)},minimum:${JSON.stringify(minimum)},bin:${JSON.stringify(bin)}})`);
}

// Well before any age the tests use.
export const old = "2026-01-01T00:00:00Z";

/** A package that provides `tool` with its own task `stage`, listing `listed` versions (published `published`) with the digest of what the fake task stages. */
export function provides(name: string, tool: string, version: string, listed: readonly string[], published: Record<string, string | undefined> = {}): void {
  // JSON leaves out a publication time given as undefined.
  const bin = tool.split("/").at(-1) ?? tool;
  const releases = listed.map(release => ({ version: release, published: release in published ? published[release] : old, digests: { [bin]: sha(script(tool, release)) } }));

  write(join(office, `packages/${name}/mise.toml`), '[tasks.stage]\nrun = "true"\n');

  toolPackage(name, `tools.provide(ctx,{name:${JSON.stringify(tool)},versionSetting:"version",install:mise.task("stage"),releases:function(){if (this !== undefined) throw Error("unexpected receiver"); return ${JSON.stringify(releases)}},bin:${JSON.stringify(bin)}})`, settingsSchema({ version }), 'import { tools } from "@office/tools";\nimport { mise } from "@office/mise-integration";');
}

export function select(...entries: string[]): void {
  write(join(office, "office.yaml"), `name: t\nstate: ${join(dir, "state")}\nopencode: {mode: host, url: 'http://127.0.0.1:49999'}\nminimum_release_age: 3d\npackages: [${entries.map(entry => `{name: ${entry}}`).join(", ")}]\n`);
}

/** An office selecting no package yet, with the office package's tools recorded and applied and consent to manage the machine; each test syncs once it has selected its packages. */
export async function seeded(): Promise<void> {
  mkdirSync(join(office, "packages"), { recursive: true });
  select();
  write(join(office, "office.lock"), sharedToolsLock());
  await applyOfficeTools((await readOffice(office)).state);
  await run(grantConsent(await readOffice(office), ""));
}

export function lock(tools: Record<string, LockedTool>): Promise<void> {
  return run(editLock(office, sections => {
    // The office package's own tools stay recorded beside the ones the test sets.
    const kept: [string, LockedTool][] = officeTools.map(({ tool, version }) => [tool, sections.tools.get(tool) ?? { version }]);

    sections.tools = new Map([...kept, ...Object.entries(tools)]);
  }));
}

export type Call = { argv: readonly string[]; cwd: string; env: Readonly<Partial<Record<string, string>>>; files: string[] };

/**
 * A fake mise for staging. `install` puts each exact tool of the folder's mise.toml in the data
 * folder, or fails as mise does for a tool in `broken`, with that error. `run stage` runs the
 * calling package's fake task: it writes the tool's script into the staging folder (altered for a
 * tool in `wrong`), or fails for a tool in `failing`.
 */
export function fakeMise({ broken = {}, failing = [], foreign = false, wrong = [] }: { broken?: Record<string, string>; failing?: readonly string[]; foreign?: boolean; wrong?: readonly string[] } = {}) {
  const calls: Call[] = [];
  const installed = (env: Readonly<Record<string, string>>, tool: string, version: string) => join(env.MISE_DATA_DIR, "installs", tool.replace(/\W+/g, "-"), version);

  const run: Run = (argv, { cwd, env }) => Effect.sync(() => {
    calls.push({ argv, cwd, env, files: readdirSync(cwd).map(name => `${name}: ${statSync(join(cwd, name)).isFile() ? readFileSync(join(cwd, name), "utf8") : "folder"}`) });
    const [command, ...args] = argv.slice(2);

    if (command === "tasks") return { status: 0, stdout: JSON.stringify({ name: args[1], source: foreign ? join(office, "mise.toml") : join(cwd, "mise.toml") }), stderr: "" };

    if (command === "run") {
      if (failing.includes(env.OFFICE_TOOL_NAME)) return { status: 1, stdout: "", stderr: `task ${args[0]} failed` };
      const staged = join(env.OFFICE_STAGE_DIR, env.OFFICE_TOOL_NAME.split("/").at(-1) ?? "");

      write(staged, `${script(env.OFFICE_TOOL_NAME, env.OFFICE_TOOL_VERSION)}${wrong.includes(env.OFFICE_TOOL_NAME) ? "echo altered\n" : ""}`);
      chmodSync(staged, 0o755);

      return { status: 0, stdout: "", stderr: "" };
    }

    const wanted = Schema.decodeUnknownSync(Schema.Struct({ tools: Schema.Record(Schema.String, Schema.String) }))(Bun.TOML.parse(readFileSync(join(cwd, "mise.toml"), "utf8"))).tools;

    if (command === "install") {
      for (const [tool, version] of Object.entries(wanted)) {
        if (tool in broken) return { status: 1, stdout: "", stderr: `mise ERROR Failed to install ${tool}@${version}: ${broken[tool]}\nmise ERROR Run with --verbose or MISE_VERBOSE=1 for more information` };
        const folder = installed(env, tool, version);

        write(join(folder, "bin", tool.split(/[:/]/).at(-1) ?? tool), script(tool, version));
        chmodSync(join(folder, "bin", tool.split(/[:/]/).at(-1) ?? tool), 0o755);
      }

      return { status: 0, stdout: "", stderr: "" };
    }

    const spec = command === "where" ? args[0] : args[2];
    const at = spec.lastIndexOf("@");
    const folder = installed(env, spec.slice(0, at), spec.slice(at + 1));

    if (command === "where") return { status: 0, stdout: `${folder}\n`, stderr: "" };
    // The install exposes whichever executable is asked for.
    const path = join(folder, "bin", args[0]);

    if (!existsSync(path)) {
      write(path, script(spec, args[0]));
      chmodSync(path, 0o755);
    }

    return { status: 0, stdout: `${path}\n`, stderr: "" };
  });

  return { run, calls };
}

export async function apply(mise: ReturnType<typeof fakeMise>, upgrade = false) {
  const config = await readOffice(office);
  const gathered = await run(gatherPackages(config, { machine: true }));

  expect(gathered.problems).toEqual([]);

  return run(applyTools(config, gathered.packages, { mise: ["sfw", "mise"], run: mise.run, env: process.env, upgrade, releases: liveReleases }));
}

/** What activation owns: the applied record and the generation the current link names. */
export async function active() {
  const tools = toolsState(await readOffice(office));

  return { record: existsSync(activeRecord(tools)) ? readFileSync(activeRecord(tools), "utf8") : undefined, projection: existsSync(currentLink(tools)) ? join(tools, readlinkSync(currentLink(tools))) : undefined };
}

/** What `bin` of `name` resolves to for a consumer needing `minimum`. */
export async function resolved(name: string, bin: string, minimum: string) {
  const tools = toolsState(await readOffice(office));

  return run(readRecord(tools).pipe(Effect.flatMap(record => resolveIn(record, { name, minimum, bin }, tools))));
}

/** What a managed tool's identity is once staged by the fake: its executable's name and SHA-256. */
export const measured = (tool: string, version: string, bin = tool.split(/[:/]/).at(-1) ?? tool) => `${bin} ${sha(script(tool, version))}`;
