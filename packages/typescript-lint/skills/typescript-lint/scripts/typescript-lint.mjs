#!/usr/bin/env node
// Runs oxlint read-only with Cloudflare's preset, vendored beside this script, type-aware where a
// target has a project. Plain Node with no dependencies, so it runs on any target as it is: nothing
// is installed in or written to the target, and the target's own oxlint configuration isn't read.
import { spawnSync } from "node:child_process";
import { accessSync, constants, cpSync, existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, extname, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const skillDir = resolve(import.meta.dirname, "..");
const usage = "Usage: typescript-lint.mjs <target-path>... [--effect]";
const oxlintMinimum = "1.95.0";
const effectRules = ["no-manual-effect-error-tag", "no-manual-tag-comparison", "no-manual-tagged-construction", "no-service-constructor-imports"];
const lintable = new Set([".js", ".mjs", ".cjs", ".jsx", ".ts", ".mts", ".cts", ".tsx", ".vue", ".svelte", ".astro"]);

function fail(message) {
  console.error(`typescript-lint: ${message}`);
  process.exit(2);
}

function shown(path) {
  const way = relative(process.cwd(), path);

  return way === "" || way.startsWith("..") ? path : way;
}

const args = process.argv.slice(2);

if (args.length === 0 || args[0] === "--help") {
  console.error(usage);
  process.exit(args.length === 0 ? 2 : 0);
}

let effect = false;
const operands = [];

for (const arg of args) {
  if (arg === "--effect") {
    effect = true;
  } else if (arg.startsWith("--")) {
    fail(`unsupported argument: ${arg}`);
  } else {
    operands.push(arg);
  }
}

if (operands.length === 0) {
  fail("expected at least one target path");
}

// Every operand is checked before anything runs, so a bad later path never gives a partial check.
for (const operand of operands) {
  if (operand.length === 0) {
    fail("target path must not be empty");
  }

  if (!existsSync(resolve(operand))) {
    fail(`target does not exist: ${resolve(operand)}`);
  }
}

/** Whether git ignores a folder; oxlint then finds no files in it and exits 0, which reads as clean. */
function ignoredByGit(folder) {
  return spawnSync("git", ["check-ignore", "--quiet", folder], { cwd: folder, stdio: "ignore" }).status === 0;
}

const targets = [];

for (const operand of operands) {
  const target = resolve(operand);
  const info = statSync(target);

  if (info.isDirectory() && ignoredByGit(target)) {
    fail(`${shown(target)} is ignored by git, so oxlint would find no files in it; name its files instead`);
  }

  // Oxlint reads only these; given anything else it says "No files found" and fails, which agents
  // took as a problem to work around (extracting an HTML page's inline script).
  if (info.isFile() && !lintable.has(extname(target).toLowerCase())) {
    console.error(`typescript-lint: skipped ${shown(target)}: not a JavaScript or TypeScript file, so there is nothing to check (scripts inside HTML aren't checked)`);
    continue;
  }

  targets.push(target);
}

if (targets.length === 0) {
  console.error("typescript-lint: nothing to check");
  process.exit(0);
}

// The tools come from the caller's PATH, where an office puts the copies it pins first. The npm
// shims run `node` from PATH, and the preset needs a Node that loads its config, so this script's
// own Node goes first on the tools' PATH only.
const path = [dirname(process.execPath), process.env.PATH ?? ""].join(delimiter);

function onPath(name) {
  for (const folder of (process.env.PATH ?? "").split(delimiter)) {
    if (folder === "") {
      continue;
    }

    const candidate = resolve(folder, name);

    try {
      accessSync(candidate, constants.X_OK);

      if (statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // Missing or not executable here: look in the next folder.
    }
  }

  return undefined;
}

/** Compares dotted release numbers; a prerelease of the same release counts as below it. */
function atLeast(version, minimum) {
  const [core, prerelease] = version.split(/-(.*)/s);
  const [have, want] = [core.split(".").map(Number), minimum.split(".").map(Number)];

  for (let index = 0; index < want.length; index++) {
    if ((have[index] ?? 0) !== want[index]) {
      return (have[index] ?? 0) > want[index];
    }
  }

  return prerelease === undefined;
}

const oxlint = onPath("oxlint");

if (oxlint === undefined) {
  fail("oxlint isn't on PATH; run office up in an office that selects the typescript-lint package");
}

const reported = spawnSync(oxlint, ["--version"], { encoding: "utf8", env: { ...process.env, PATH: path } });
const oxlintVersion = /\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?/.exec(reported.stdout ?? "")?.[0];

if (oxlintVersion === undefined) {
  fail(`${oxlint} --version printed no version; run office up`);
}

if (!atLeast(oxlintVersion, oxlintMinimum)) {
  fail(`oxlint ${oxlintVersion} at ${oxlint} is older than ${oxlintMinimum}; run office up`);
}

// --- Which targets can be type-checked: a tsconfig.json and a node_modules in or above each.

function nearest(start, entry) {
  for (let folder = start; ; folder = dirname(folder)) {
    if (existsSync(join(folder, entry))) {
      return folder;
    }

    if (dirname(folder) === folder) {
      return undefined;
    }
  }
}

const typed = [];
const untyped = [];

for (const target of targets) {
  const start = statSync(target).isDirectory() ? target : dirname(target);
  const missing = ["tsconfig.json", "node_modules"].find(entry => nearest(start, entry) === undefined);

  if (missing === undefined) {
    typed.push(target);
  } else {
    untyped.push(target);
    console.error(`typescript-lint: ${shown(target)}: no ${missing} in or above it, so type-aware rules are off for it`);
  }
}

const tsrsLint = typed.length > 0 ? onPath("tsrs-lint") : undefined;

if (typed.length > 0 && tsrsLint === undefined) {
  fail("tsrs-lint isn't on PATH; run office up in an office that selects the typescript-lint package");
}

// --- An isolated configuration in a temporary folder, one oxlint run for typed targets and one for the rest.

const tempDir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "typescript-lint-"));

function writeConfig(typeAware) {
  const preset = pathToFileURL(join(tempDir, "node_modules/@cloudflare/oxlint-config/index.js")).href;
  const plugins = effect ? [{ name: "effect", specifier: pathToFileURL(join(skillDir, "vendor/effect/index.js")).href }] : [];
  // no-control-regex's remedy for an intended control character is a disable comment, which the
  // checkpoint bans; matching a terminal's ESC has no other spelling.
  const rules = { "no-control-regex": "off" };
  // Cloudflare's README: "Add a file override where logging is expected", scripts being its example.
  const overrides = [{ files: ["**/scripts/**", "**/bin/**"], rules: { "no-console": "off" } }];

  if (effect) {
    Object.assign(rules, Object.fromEntries(effectRules.map(rule => [`effect/${rule}`, "error"])));
    // prefer-top-level-await reads a module-level `Effect.catch(...)` as a promise chain.
    rules["unicorn/prefer-top-level-await"] = "off";
    // React's rules-of-hooks reads Effect's `Service.use(...)` as React's `use` hook; JSX files keep it.
    overrides.push({ files: ["**/*.{ts,mts,cts,js,mjs,cjs}"], rules: { "react/rules-of-hooks": "off" } });
  }
  const config = join(tempDir, `oxlint.${typeAware ? "typed" : "untyped"}.config.mjs`);

  // The preset sets typeAware itself, so it is always set here.
  writeFileSync(config, `import cloudflare from ${JSON.stringify(preset)};

export default {
  extends: [cloudflare],
  env: cloudflare.env,
  ignorePatterns: cloudflare.ignorePatterns,
  options: { ...cloudflare.options, typeAware: ${typeAware} },
  jsPlugins: ${JSON.stringify(plugins)},
  rules: ${JSON.stringify(rules)},
  overrides: ${JSON.stringify(overrides)},
};
`);

  return config;
}

function run(typeAware, files) {
  const env = { ...process.env, PATH: path, OXLINT_DISABLE_CONFIG_LOOKUP: "true" };

  if (typeAware) {
    env.OXLINT_TSGOLINT_PATH = tsrsLint;
  } else {
    delete env.OXLINT_TSGOLINT_PATH;
  }

  const result = spawnSync(oxlint, ["--config", writeConfig(typeAware), "--disable-nested-config", ...(typeAware ? ["--type-aware"] : []), ...files], { cwd: tempDir, stdio: "inherit", env });

  if (result.error !== undefined) {
    throw result.error;
  }

  return result.status ?? 1;
}

try {
  // Git and office's package copy leave out node_modules folders, so the preset is kept as
  // vendor/packages/ and its imports resolve once copied under one. Node resolves ESM through real
  // paths, so a link wouldn't do.
  cpSync(join(skillDir, "vendor/packages"), join(tempDir, "node_modules"), { recursive: true });

  const statuses = [];

  if (typed.length > 0) {
    statuses.push(run(true, typed));
  }

  if (untyped.length > 0) {
    statuses.push(run(false, untyped));
  }

  process.exitCode = Math.max(...statuses);
} finally {
  rmSync(tempDir, { recursive: true, force: true });
}
