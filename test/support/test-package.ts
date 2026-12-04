// Writes a package for a test: its definition and the package.json that names it.
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, sep } from "node:path";

import { floors } from "../../packages/office/floors.ts";
import { activate } from "../../src/features/tools/applied.ts";
import type { AppliedExecutable, AppliedTool } from "../../src/features/tools/applied.ts";
import { defaultPins } from "../../src/versions.ts";
import { run } from "./effect.ts";

export type PackageOptions = {
  /** The name the office selects it under; defaults to the folder's name. */
  name?: string;
  dependencies?: Array<string>;
  exports?: unknown;
};

/** The package.json of a package selected as `name` whose definition is `definition`. */
type PackageJson = { name: string; exports?: unknown; office: { definition: string; dependencies?: Array<string> } };

export function packageJsonText(name: string, definition = "office.ts", { dependencies, exports }: Omit<PackageOptions, "name"> = {}) {
  const json: PackageJson = { name: `@office/${name}`, office: { definition: `./${definition}` } };

  if (exports !== undefined) {
    json.exports = exports;
  }

  if (dependencies) {
    json.office.dependencies = dependencies.map(dep => `@office/${dep}`);
  }

  return `${JSON.stringify(json, null, 2)}\n`;
}

type SettingType = "string" | "number" | "boolean";

const schemaOf = { string: "Schema.String", number: "Schema.Number", boolean: "Schema.Boolean" } satisfies Record<SettingType, string>;

/**
 * A settings `Schema.Struct` as source text: each of `defaults` typed by its value, with it as its
 * default, and each of `required` with its type and no default.
 */
export function settingsSchema(defaults: Record<string, string | number | boolean>, required: Record<string, SettingType> = {}) {
  const fields = [
    ...Object.entries(defaults).map(([key, value]) => `${JSON.stringify(key)}: ${schemaOf[typeof value === "number" ? "number" : typeof value === "string" ? "string" : "boolean"]}.pipe(Schema.withDecodingDefaultKey(Effect.succeed(${JSON.stringify(value)})))`),
    ...Object.entries(required).map(([key, type]) => `${JSON.stringify(key)}: ${schemaOf[type]}`),
  ];

  return `Schema.Struct({ ${fields.join(", ")} })`;
}

/**
 * The source of a definition module whose default export is `Package.define(<body>)`: it imports
 * `effect` and `effect/process` as a package does, from the executable, and `prelude` holds any
 * statements before it (imports, a marker).
 */
export function definitionText(body: string, prelude = "") {
  return `import { Console, Effect, FileSystem, Schema } from "effect";\nimport { ChildProcess, ChildProcessSpawner } from "effect/process";\nimport { Package, PackageError, Registry } from "@office/sdk";\n${prelude}\nexport default Package.define(${body});\n`;
}

/**
 * Writes the definition `file` with `text` (usually from `definitionText`) and the package.json
 * that names it.
 */
export function writePackage(file: string, text: string, options: PackageOptions = {}) {
  const dir = dirname(file);
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, text);
  writeFileSync(join(dir, "package.json"), packageJsonText(options.name ?? basename(dir), basename(file), options));
}

/** A seed as a test package declares it to the seeds package: a destination and one of source and text. */
export type TestSeed = { destination: string; source: string } | { destination: string; text: string };

/**
 * A definition that declares `seeds` in its setup, through a handle with the seeds registry's id
 * (handles match by id), so a package run from source needs no `@office/seeds` import.
 */
export function seedingDefinition(seeds: Array<TestSeed>) {
  return definitionText(`{ setup: ctx => Effect.forEach(${JSON.stringify(seeds)}, seed => seeds.add(ctx, seed), { discard: true }) }`, 'const seeds = Registry.define({ id: "seeds", schema: Schema.Struct({}) });');
}

/** A definition whose `sync` writes `text` to `file` in the office, so a test sees whether, and from which version, it ran. */
export function markingDefinition(file: string, text: string, fields = "") {
  return definitionText(`{ ${fields}${fields ? ", " : ""}sync: ({ office }) => Effect.sync(() => { mkdirSync(dirname(join(office.dir, ${JSON.stringify(file)})), { recursive: true }); writeFileSync(join(office.dir, ${JSON.stringify(file)}), ${JSON.stringify(text)}); }) }`, 'import { mkdirSync, writeFileSync } from "node:fs"; import { dirname, join } from "node:path";');
}

/**
 * A definition that registers its `directory` as its OpenCode server plugin and, with `panel`, that
 * bundle as its desktop panel; `fields` are more of its fields, each followed by a comma. Write it
 * with `{ dependencies: ["opencode"] }`; from source, its office must have synced once before.
 */
export function pluginDefinition(directory = "plugin", { panel, fields = "" }: { panel?: string; fields?: string } = {}) {
  const calls = [`opencode.plugins.add(ctx, ${JSON.stringify({ directory })})`, ...(panel === undefined ? [] : [`opencode.panels.add(ctx, ${JSON.stringify({ file: panel })})`])];

  return definitionText(`{ ${fields} setup: ctx => Effect.all([${calls.join(", ")}], { discard: true }) }`, 'import { opencode } from "@office/opencode";');
}

/** The office package's shared tools by the backends mise's registry names, each at its floor, with the executables it exposes. */
export const officeTools = [
  { short: "sops", tool: "aqua:getsops/sops", version: floors.sops, bin: ["sops"] },
  { short: "age", tool: "aqua:FiloSottile/age", version: floors.age, bin: ["age", "age-keygen"] },
  { short: "gh", tool: "aqua:cli/cli", version: floors.gh, bin: ["gh"] },
];

/** `mise registry --json` entries for the office package's tools, for a fake mise's registry. */
export const officeRegistry = officeTools.map(({ short, tool }) => ({ short, backends: [tool] }));

/** `mise registry --json` entries for the tools the template's commit-hooks and secret-scanning require by short name. */
export const templateRegistry = [{ short: "pre-commit", backends: ["aqua:pre-commit/pre-commit"] }, { short: "gitleaks", backends: ["aqua:gitleaks/gitleaks"] }];

/** A shell line for a fake mise script: it answers `mise registry --json` with the built-ins' short names, as an office reads them. */
export const fakeRegistry = `[ "$*" != "registry --json" ] || { echo '${JSON.stringify([...officeRegistry, { short: "bun", backends: ["core:bun"] }, { short: "aws-cli", aliases: ["aws", "awscli"], backends: ["aqua:aws/aws-cli"] }, ...templateRegistry])}'; exit 0; }\n`;

/** A dry run's lines planning the office package's tools at their floors, as `mise upgrade --bump --dry-run` prints them. */
export const officePlan = officeTools.map(({ tool, version }) => `Would install ${tool}@${version}\n`).join("");

/** Whether a tool is one of the office package's, which every office requires. */
export function isOfficeTool(name: string): boolean {
  return officeTools.some(({ tool }) => tool === name);
}

/**
 * office.lock's `tools:` section recording the office package's shared tools at their floors,
 * so an office's sync finds them served and asks mise
 * nothing; `more` adds lines such as `  core:bun: { version: 1.4.4 }`.
 */
export function sharedToolsLock(...more: Array<string>): string {
  return ["tools:", ...officeTools.map(({ tool, version }) => `  ${tool}: { version: ${version} }`), ...more, ""].join("\n");
}

/** The other built-ins' shared tools at the versions the definition fixture's office.lock records, for a fixture that runs up. */
export const builtinTools = [
  { short: "npm:agent-browser", tool: "npm:agent-browser", version: "0.43.0", bin: ["agent-browser"] },
  { short: "bun", tool: "core:bun", version: "1.4.4", bin: ["bun"] },
  { short: "aws-cli", tool: "aqua:aws/aws-cli", version: "2.40.4", bin: ["aws"] },
  { short: "pre-commit", tool: "aqua:pre-commit/pre-commit", version: "4.7.0", bin: ["pre-commit"] },
  { short: "gitleaks", tool: "aqua:gitleaks/gitleaks", version: "8.30.1", bin: ["gitleaks"] },
];

/**
 * The applied record of `state` with the office package's tools, and `more`, active at their floors, as stand-in executables in `state` with their SHA-256.
 * With `real`, SOPS and age are the host's, which `bin/test` puts on PATH: each stand-in runs it.
 */
export async function applyOfficeTools(state: string, more: ReadonlyArray<(typeof officeTools)[number]> = [], { real = false }: { real?: boolean } = {}): Promise<void> {
  const folder = join(state, "tools/fixture");
  const tools = new Map<string, AppliedTool>();

  const root = process.env.OFFICE_TEST_ROOT;

  if (!root || !state.startsWith(root + sep)) {
    throw new Error(`not a test state directory: ${state}`);
  }
  let parent = root;

  for (const part of relative(root, folder).split(sep)) {
    if (part === "..") {
      throw new Error(`not a test state directory: ${state}`);
    }
    parent = join(parent, part);
    const existing = lstatSync(parent, { throwIfNoEntry: false });

    if (!existing) {
      mkdirSync(parent);
    } else if (!existing.isDirectory()) {
      throw new Error(`not a test directory: ${parent}`);
    }
  }

  for (const { short, tool, version, bin } of [...officeTools, ...more]) {
    const executables = bin.map((name): [string, AppliedExecutable] => {
      const host = real && ["sops", "age"].includes(short) ? Bun.which(name) : null;

      if (real && ["sops", "age"].includes(short) && host === null) {
        throw new Error(`${name} isn't on the tests' PATH: bin/test exposes the host's`);
      }
      const text = host === null ? `#!/bin/sh\necho "${name} ${version}"\n` : `#!/bin/sh\nexec '${host}' "$@"\n`;

      writeFileSync(join(folder, name), text, { mode: 0o755, flag: "wx" });

      return [name, { path: join(folder, name), sha256: `sha256:${createHash("sha256").update(text).digest("hex")}` }];
    });

    tools.set(tool, { version, identity: executables.map(([name, { sha256 }]) => `${name} ${sha256}`).join(", "), names: [short], bin: Object.fromEntries(executables) });
  }

  await run(activate({ state }, { tools, highest: new Map([...officeTools, ...more].map(({ tool, version }) => [tool, version])) }));
}

/** Offline registry for fixture offices. An unexpected mise operation fails rather than reaching the host. */
export function pinnedMise(folder: string): void {
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "mise"), `#!/bin/sh\n[ "$*" != --version ] || { echo ${defaultPins.mise.version}; exit 0; }\n${fakeRegistry}echo "unexpected mise call: $*" >&2\nexit 1\n`, { mode: 0o755, flag: "wx" });
}
