// The programs the office CLI runs on the host. A tool the CLI itself calls belongs to the CLI:
//
// - mise, which installs everything else, is the one program it keeps privately, in host-tools, off
//   PATH, at the newest stable release three days old: it is needed before any office exists.
// - SOPS, age (with age-keygen), gh and pre-commit are the required `office` package's tools, which
//   `office up` applies as the office's shared tools (src/features/tools/). The CLI runs the applied
//   one; until there is one, the newest copy found serves: one mise installed, found through `mise
//   ls` and `mise which --tool` (no shims, PATH, link or consent needed, so it works from cron,
//   systemd timers and CI before office sync has linked anything), or one on PATH.
//
// `office setup` installs the package's starting versions with mise into mise's own install folder
// (through Socket Firewall where it applies). It keeps one more thing in host-tools: `bin/gh`, a link to
// that gh, the stable path git's credential helper names, since the install's own path changes
// with every version.
import { dirname, join } from "node:path";

import { Effect, FileSystem, Schema } from "effect";
import type * as HttpClient from "effect/http/HttpClient";

import { plain, plainPromise } from "../../lib/plain.ts";
import { type Office, OfficeError } from "../../office.ts";
import { floors } from "../../../packages/office/floors.ts";
import { newestRelease, type Candidate } from "./releases.ts";
import { hostToolsRoot, installMise, type InstalledTool, miseExecutable, reported, unsupportedHost } from "./mise-bootstrap.ts";
import { appliedExecutable } from "./applied.ts";
import { machineFolders } from "../machine/paths.ts";
import { runCommand } from "./process.ts";
import { decode, openDecodeOptions } from "../../parse.ts";
import { compareVersions } from "../../versions.ts";
import { currentReporter, progress, say, stream, warn } from "../../report/index.ts";
import { displayLines } from "../../report/reporter.ts";
import { miseInstallCommand } from "./firewall.ts";

/** A command the office CLI runs that comes from the office package's tools. */
export type OfficeCommand = "sops" | "age" | "age-keygen" | "gh" | "pre-commit";

/** The office package's tool each command comes from, by its mise name. */
const packageTool = { sops: "sops", age: "age", "age-keygen": "age", gh: "gh", "pre-commit": "pre-commit" } satisfies Record<OfficeCommand, string>;

/** The commands of each of the office package's tools. */
function commandsOf(tool: string): OfficeCommand[] {
  return tool === "age" ? ["age", "age-keygen"] : tool === "sops" || tool === "gh" || tool === "pre-commit" ? [tool] : [];
}

/** What the office's secrets need before anything else; gh and pre-commit only serve what uses them. */
export const required: OfficeCommand[] = ["sops", "age", "age-keygen"];

/** Every command the CLI runs from the office package's tools. */
export const officeCommands: OfficeCommand[] = ["sops", "age", "age-keygen", "gh", "pre-commit"];

/** The repository each of the office package's tools is built from, which other mise backends name it by. */
const repositories = { sops: "getsops/sops", age: "filosottile/age", gh: "cli/cli", "pre-commit": "pre-commit/pre-commit" } satisfies Record<string, string>;

/**
 * Which of the office package's tools a mise.toml key names, or undefined: its registry name, or a
 * backend for the same repository (`aqua:cli/cli`, `github:getsops/sops[bin=sops]`, `pypi:pre-commit`).
 */
export function officeToolNamed(key: string): string | undefined {
  const name = key.replace(/\[.*\]$/, "").toLowerCase();

  return Object.entries(repositories).find(([tool, repository]) => name === tool || name === `pypi:${tool}` || name === repository || name.endsWith(`:${repository}`))?.[0];
}

/** The stable link to the office's gh that git's credential helper names. */
export const ghLink = Effect.map(machineFolders, folders => join(hostToolsRoot(folders), "bin/gh"));

export const installedTool = Effect.fn("hostTools.installedTool")(function* (tool: "mise") {
  const path = yield* miseExecutable();

  return path === undefined ? undefined : yield* reported(tool, path);
});

/** mise, on PATH or the private copy: the one program office installs for itself. */
export const hostTool = Effect.fn("hostTools.hostTool")(function* (tool: "mise") {
  const installed = yield* installedTool(tool);

  if (installed === undefined) return yield* new OfficeError({ message: `${tool} is missing or cannot report its version; run office setup --install-deps, or install it on the host PATH` });

  return installed.path;
});

/**
 * Runs mise outside any office and without its config files: `which --tool` and `ls` read only its
 * installs, which no config selects, and `install` of exact versions selects nothing.
 */
/** mise without any config, answering yes and never updating itself. */
const miseFlags = { MISE_NO_CONFIG: "1", MISE_YES: "1", MISE_NO_AUTO_UPDATE: "1" };

/** This process's environment with `miseFlags`, for an install that streams its output. */
function miseEnvironment(): NodeJS.ProcessEnv {
  return { ...process.env, ...miseFlags };
}

/** What mise printed, trimmed, or undefined when it failed. */
const runMise = Effect.fnUntraced(function* (mise: string, args: string[]) {
  const ran = yield* runCommand([mise, ...args], { cwd: "/", timeout: 600_000, env: miseFlags, extendEnv: true });

  return ran.status === 0 ? ran.stdout.trim() : undefined;
});

/** Where mise installed `command` of `tool` at `version`, or undefined when that version isn't installed. */
function misePath(mise: string, command: OfficeCommand, version: string) {
  return runMise(mise, ["which", command, `--tool=${packageTool[command]}@${version}`]);
}

/** `command` from mise's install of `tool` at `version`, or undefined when that version isn't installed or doesn't run. */
const miseCopy = Effect.fnUntraced(function* (mise: string, command: OfficeCommand, version: string) {
  const path = yield* misePath(mise, command, version);
  const found = path === undefined ? undefined : yield* reported(command, path);

  return found?.version === version ? found : undefined;
});

const Installs = Schema.Array(Schema.Struct({ version: Schema.String, installed: Schema.optionalKey(Schema.Boolean) }));

/** The newest version of `tool` mise has installed, whichever config selects it or none. */
const newestMiseInstall = Effect.fnUntraced(function* (mise: string, command: OfficeCommand) {
  const text = yield* runMise(mise, ["ls", "--installed", "--json", packageTool[command]]);
  const versions = text === undefined ? undefined : yield* Effect.try(() => decode(Installs, JSON.parse(text), openDecodeOptions)).pipe(Effect.orElseSucceed(() => undefined));

  if (versions === undefined || !versions.ok) return undefined;

  const newest = versions.value.filter((entry) => entry.installed !== false && /^\d+\.\d+\.\d+$/.test(entry.version)).map((entry) => entry.version).sort(compareVersions).at(-1);

  return newest === undefined ? undefined : yield* miseCopy(mise, command, newest);
});

/** Embedded floors work even when installed packages cannot load. */
export function startingVersions() {
  return { ...floors };
}

/** Where the CLI found an office command, and whether it is the shared tool office up applied. */
export type OfficeTool = InstalledTool & { managed: boolean };

/**
 * A command of the office package's tools: the shared tool applied on this machine that exposes
 * it, else the newest copy mise installed or on PATH.
 */
export const officeTool = Effect.fn("hostTools.officeTool")(function* (office: Office, command: OfficeCommand) {
  const applied = yield* appliedExecutable(office, command);

  if (applied !== undefined) return { ...applied, managed: true } satisfies OfficeTool;
  const mise = (yield* installedTool("mise"))?.path;

  const found = [mise === undefined ? undefined : yield* newestMiseInstall(mise, command), yield* reported(command, command)]
    .filter((candidate) => candidate !== undefined)
    .sort((left, right) => compareVersions(left.version, right.version))
    .at(-1);

  return found === undefined ? undefined : { ...found, managed: false } satisfies OfficeTool;
});

/** The path of an office command, or an error saying how to install it. */
export const requireOfficeTool = Effect.fn("hostTools.requireOfficeTool")(function* (office: Office, command: OfficeCommand) {
  const found = yield* officeTool(office, command);

  if (found === undefined) return yield* new OfficeError({ message: `${command} isn't installed on this host: office setup --install-deps installs the office package's version (office up then applies the office's shared tool), or install it on PATH` });

  return found.path;
});

export function needsInstall(installed: InstalledTool | undefined, candidate: string): boolean {
  return installed === undefined || compareVersions(installed.version, candidate) < 0;
}

/** Points `link` at `target`, replacing what was there in one rename. */
const relink = Effect.fnUntraced(function* (link: string, target: string) {
  const fs = yield* FileSystem.FileSystem;
  const temporary = `${link}.${process.pid}.new`;

  yield* fs.makeDirectory(dirname(link), { recursive: true });

  yield* fs.symlink(target, temporary).pipe(
    Effect.andThen(fs.rename(temporary, link)),
    Effect.ensuring(fs.remove(temporary, { force: true }).pipe(Effect.ignore)),
  );
});

/** Where `path` leads, or undefined for a dangling link or nothing. */
const resolved = (path: string) => FileSystem.FileSystem.use(fs => fs.realPath(path)).pipe(Effect.orElseSucceed(() => undefined));

/** Points `bin/gh` in host-tools at the office's gh, so git's credential helper keeps one path across versions. */
const linkGh = Effect.fnUntraced(function* (installed: Map<OfficeCommand, InstalledTool>) {
  const gh = installed.get("gh");
  const link = yield* ghLink;

  if (gh === undefined || (yield* resolved(link)) === (yield* resolved(gh.path))) return [];

  yield* relink(link, gh.path);

  return [`gh: ${link} now links to gh ${gh.version}, the office's, so git's credential helper keeps one path across versions`];
});

function describe(tool: string, installed: InstalledTool | undefined, version: string) {
  return plain(() => say(`${tool}: ${installed?.version ?? "missing"} -> ${version}${installed === undefined ? "" : ` (current: ${installed.path})`}`));
}

type InstallCommand = Effect.Success<ReturnType<typeof miseInstallCommand>>;

type OnboardOptions = {
  installer?: (mise: string, env: NodeJS.ProcessEnv) => Effect.Effect<InstallCommand, OfficeError, FileSystem.FileSystem>;
  lookupMise?: () => Effect.Effect<Candidate | undefined, OfficeError, HttpClient.HttpClient | FileSystem.FileSystem>;
};

/** A tool of the office package that isn't installed at the office's version. */
type Proposal = { tool: string; version: string; current: InstalledTool | undefined };

/**
 * `office setup`'s dependencies: mise, privately, then the office package's tools at the versions
 * the office pins, installed by mise into its own install folder. Permission is scoped to this
 * setup invocation, never a persistent auto-update preference: `--install-deps` or one yes covers
 * all of it. SOPS and age are required; gh and pre-commit serve only what uses them.
 */
export const onboardHostTools = Effect.fn("hostTools.onboard")(function* (
  office: Office,
  installDeps: boolean,
  confirm: ((text: string) => Promise<string>) | undefined,
  { installer = (mise, env) => miseInstallCommand(office, mise, env), lookupMise = () => newestRelease("mise", "3d").pipe(Effect.map(found => found.chosen)) }: OnboardOptions = {},
) {
  const wanted = startingVersions();
  const names = Object.entries(wanted).map(([tool, version]) => `${tool} ${version}`).join(", ");
  const candidate = yield* lookupMise();
  const ask = (text: string) => confirm === undefined ? Effect.succeed(undefined) : plainPromise(() => confirm(text));

  if (candidate === undefined) return yield* new OfficeError({ message: "no stable mise release at least three days old was found" });

  let mise = yield* installedTool("mise");
  const miseNeeded = needsInstall(mise, candidate.version);
  let authorized = installDeps;

  // Bootstrap/update mise first: the office's tools install through it. One consent covers both.
  if (miseNeeded) {
    yield* describe("mise", mise, candidate.version);
    const root = hostToolsRoot(yield* machineFolders);

    yield* plain(() => say(`Office can install verified mise ${candidate.version} (published ${candidate.published}) in ${root}, then the office package's tools (${names}) with it, into mise's own install folder. No mise config, global selection or shell profile changes.`));

    if (!authorized && confirm !== undefined) authorized = (yield* ask("Install these host dependencies? [yes/no]")) === "yes";

    if (authorized) {
      yield* plain(() => progress(`installing mise ${candidate.version}`));
      yield* installMise(candidate);
      mise = yield* installedTool("mise");
    }
  }

  const proposals: Proposal[] = [];

  // A tool the office's shared tools already apply is theirs: setup neither proposes nor checks it.
  const applied = (tool: string) => Effect.gen(function* () {
    if (commandsOf(tool).length === 0) return false;

    for (const command of commandsOf(tool)) {
      if ((yield* appliedExecutable(office, command)) === undefined) return false;
    }

    return true;
  });

  for (const [tool, version] of Object.entries(wanted)) {
    const commands = commandsOf(tool);

    if (yield* applied(tool)) continue;
    const found = mise;
    const present = found !== undefined && (yield* Effect.forEach(commands, command => miseCopy(found.path, command, version))).every(copy => copy !== undefined);

    if (present) continue;

    const current = commands[0] === undefined ? undefined : yield* officeTool(office, commands[0]);

    proposals.push({ tool, version, current });
  }

  if (proposals.length > 0 && !miseNeeded) {
    for (const proposal of proposals) yield* describe(proposal.tool, proposal.current, proposal.version);

    if (!authorized) {
      yield* plain(() => say(`mise (${mise?.path ?? "missing"}) installs them into its own install folder; no mise config, global selection or shell profile changes.`));

      if (confirm !== undefined) authorized = (yield* ask("Install the office's tools? [yes/no]")) === "yes";
    }
  }

  if (mise === undefined || (proposals.length > 0 && !authorized)) {
    const missing = yield* Effect.filter(required, command => Effect.map(officeTool(office, command), found => found === undefined));

    if (missing.length > 0) return yield* new OfficeError({ message: `required host dependencies (${missing.join(", ")}) are missing; rerun office setup --install-deps, or install them manually on PATH` });

    yield* plain(() => say("Installation not authorized; continuing with the installed tools. Nothing was changed."));

    return;
  }

  const installedMise = mise;

  if (miseNeeded && !authorized) yield* plain(() => say(`Keeping mise ${installedMise.version}; its update wasn't authorized.`));

  // mise's last lines when it failed, for a reporter to show with the warning.
  let said: string[] = [];

  if (proposals.length > 0) {
    const unsupported = unsupportedHost(process.platform, process.arch);

    if (unsupported !== undefined) return yield* unsupported;

    yield* plain(() => progress(`installing ${proposals.map((proposal) => `${proposal.tool} ${proposal.version}`).join(", ")} with mise`));

    // Checked command by command below; a required one missing fails setup.
    const { command, prefix, env } = yield* installer(installedMise.path, miseEnvironment());
    const result = yield* plainPromise(() => stream(command, [...prefix, "install", ...proposals.map((proposal) => `${proposal.tool}@${proposal.version}`)], { cwd: "/", timeout: 600_000, env }));

    if (result.status !== 0) said = displayLines(`${result.stdout}\n${result.stderr}`).slice(-5);
  }

  const installed = new Map<OfficeCommand, InstalledTool>();
  const failed: string[] = [];
  // Installed by mise, but `--version` doesn't run, such as pre-commit without Python 3.
  const broken: string[] = [];

  for (const [tool, version] of Object.entries(wanted)) {
    if (yield* applied(tool)) continue;

    for (const command of commandsOf(tool)) {
      const found = yield* miseCopy(installedMise.path, command, version);

      if (found !== undefined) installed.set(command, found);
      else if ((yield* misePath(installedMise.path, command, version)) !== undefined) broken.push(command === "pre-commit" ? `${command} ${version} (it needs Python 3)` : `${command} ${version}`);
      else failed.push(`${command} ${version}`);
    }
  }

  for (const line of yield* linkGh(installed)) yield* plain(() => say(line));

  if (failed.length === 0 && broken.length === 0) {
    yield* plain(() => say(`The office's tools: ${names}, installed by mise`));

    return;
  }

  const missing = yield* Effect.filter(required, command => installed.has(command) ? Effect.succeed(false) : Effect.map(officeTool(office, command), found => found === undefined));

  const message = [
    failed.length > 0 ? `mise didn't install ${failed.join(", ")}; check network access and rerun office setup --install-deps` : "",
    broken.length > 0 ? `mise installed ${broken.join(", ")}, but it doesn't run on this host (\`--version\` fails); install what it needs and rerun office setup` : "",
  ].filter(Boolean).join(". ");

  // A reporter keeps mise's output with the stage, shown if it fails; the console gets none of it.
  const withheld = failed.length > 0 ? `${message} (mise's output withheld)` : message;

  if (missing.length > 0) return yield* new OfficeError({ message: currentReporter() === undefined ? withheld : message });

  yield* plain(() => warn(said.length > 0 && currentReporter() !== undefined ? `${message}. mise said:\n${said.join("\n")}` : message, `Warning: ${withheld}`));
}, Effect.catchTag("PlatformError", (error) => Effect.fail(new OfficeError({ message: error.message }))));
