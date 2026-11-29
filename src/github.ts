// GitHub for an office, over HTTPS through gh: which declared sources are on a GitHub host and
// whether they read without a login, and the host's gh login and git wiring. gh is one of the
// office package's tools. One login, made on the host, serves cloning, agents and cron jobs.
import { homedir } from "node:os";
import { join } from "node:path";

import { Config, Effect, FileSystem, Schema, Stream } from "effect";
import { ChildProcess, type ChildProcessSpawner } from "effect/process";
import { parse } from "yaml";

import { redactUrl } from "../sdk/redact-url.ts";
import { ghLink, officeTool } from "./features/tools/host-tools.ts";
import { type InstalledTool } from "./features/tools/mise-bootstrap.ts";
import { clones } from "./layout.ts";
import { plain, plainPromise } from "./lib/plain.ts";
import type { DeclaredAccess } from "./loader/access.ts";
import { type Office, OfficeError, type Repository, updateConfig } from "./office.ts";
import { decode, openDecodeOptions } from "./parse.ts";
import { looseStruct } from "./schema.ts";
import { CommandFailed, inherit, progress, say } from "./report/index.ts";

/** A declared clone source: a reference, plugin, package or a repository a package declares, such as a working repository. */
export type Source = { what: string; url: string; pushes: boolean };

/**
 * The office's sources, with `references` the ones to clone (the applied ones in setup, the
 * gathered ones in check) and `declared` the repositories packages' access declarations name
 * (src/loader/access.ts), each read before the package's own work fetches it.
 */
export function sources(office: Office, references: readonly Repository[], declared: readonly DeclaredAccess[] = []): Source[] {
  return [
    ...clones(office, references).map((clone) => ({ what: `${clone.kind} ${clone.name}`, url: clone.url, pushes: false })),
    ...declared.map((source) => ({ what: `${source.owner} ${source.name}`, url: source.url, pushes: source.access === "read-write" })),
    ...office.packages.flatMap((entry) => (entry.source === undefined ? [] : [{ what: `package ${entry.name}`, url: entry.source.repo, pushes: false }])),
  ];
}

const optional = (name: string) => Config.String(name).pipe(Config.withDefault(undefined));

const ghVariables = Config.all({ explicit: optional("GH_CONFIG_DIR"), xdg: optional("XDG_CONFIG_HOME"), home: Config.String("HOME").pipe(Config.withDefault(homedir())) });

/** gh's configuration folder on this host, chosen as gh chooses it. */
export const ghConfigDir = Effect.fn("github.ghConfigDir")(function* () {
  const { explicit, xdg, home } = yield* ghVariables.pipe(Effect.orDie);

  return explicit ?? join(xdg ?? join(home, ".config"), "gh");
});

const Hosts = Schema.NullishOr(Schema.Record(Schema.String, Schema.NullishOr(looseStruct({}))));

/** The host names in the text of a hosts.yml; none when it isn't one. */
function hostNames(text: string): string[] {
  let document;

  try {
    document = parse(text);
  } catch {
    return [];
  }

  const result = decode(Hosts, document);

  return result.ok ? Object.keys(result.value ?? {}) : [];
}

/** The hosts the host's gh has an account for, from the names in its hosts.yml. */
export const ghHosts = Effect.fn("github.ghHosts")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const text = yield* fs.readFileString(join(yield* ghConfigDir(), "hosts.yml")).pipe(Effect.orElseSucceed(() => undefined));

  return text === undefined ? [] : hostNames(text);
});

/** The host of an HTTPS URL; undefined for SSH, local paths and other schemes. */
function httpsHost(url: string): string | undefined {
  if (!/^https:\/\//i.test(url)) return undefined;

  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

/** How a command run to its end went: the exit status (1 when it didn't start or timed out) and what it printed. */
type Ran = { status: number; stdout: string; stderr: string };

/**
 * Runs a command to its end, stdin closed and its output kept; `env` adds to this process's
 * environment. Not detached, so a Ctrl+C in the terminal reaches it too; past `timeout` it is stopped.
 */
const run = Effect.fnUntraced(function* (command: string, args: readonly string[], { env = {}, timeout }: { env?: Record<string, string>; timeout?: number } = {}) {
  const ran = Effect.scoped(Effect.gen(function* () {
    const child = yield* ChildProcess.make(command, args, { env, extendEnv: true, detached: false, stdin: "ignore" });
    const [stdout, stderr, status] = yield* Effect.all([Stream.mkString(Stream.decodeText(child.stdout)), Stream.mkString(Stream.decodeText(child.stderr)), child.exitCode], { concurrency: "unbounded" });

    return { status: Number(status), stdout, stderr } satisfies Ran;
  }));

  return yield* (timeout === undefined ? ran : ran.pipe(Effect.timeout(timeout))).pipe(
    Effect.catchTag("TimeoutError", () => Effect.succeed({ status: 1, stdout: "", stderr: "" } satisfies Ran)),
    Effect.catchTag("PlatformError", (error) => Effect.succeed({ status: 1, stdout: "", stderr: error.message } satisfies Ran)),
  );
});

/** Whether git reads `url`; with `anonymous`, without any credential helper. Never prompts. */
const reach = Effect.fnUntraced(function* (url: string, anonymous: boolean) {
  const result = yield* run("git", [...(anonymous ? ["-c", "credential.helper="] : []), "ls-remote", url, "HEAD"], {
    timeout: 60_000,
    // No terminal prompt, and no Git Credential Manager window either.
    env: { GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" },
  });

  return { ok: result.status === 0, error: result.stderr };
});

/** Reads each source at once; one result per source, in order. */
function reachAll(urls: readonly string[], { anonymous = false } = {}) {
  return Effect.forEach(urls, (url) => reach(url, anonymous), { concurrency: "unbounded" });
}

/** What the office needs from GitHub: from office.yaml, and anonymous reads of its sources. */
export type GithubPlan = {
  hosts: string[];
  /** Sources on a GitHub host that don't read without a login. */
  private: Source[];
  /** Sources on a GitHub host that agents push to, as packages declare them (read-write). */
  pushes: Source[];
  /** A login is required: a private source, or office.yaml shares the host's login. */
  needed: boolean;
};

/** The sources on a GitHub host: github.com, or one of `known`, the hosts the host's gh has an account for. */
function githubSources(office: Office, references: readonly Repository[], declared: readonly DeclaredAccess[], known: readonly string[]): Source[] {
  return sources(office, references, declared).filter((source) => {
    const host = httpsHost(source.url);

    return host !== undefined && (host === "github.com" || known.includes(host));
  });
}

/** The GitHub hosts the office uses, given `known`, the hosts the host's gh has an account for. */
function hostsOf(office: Office, references: readonly Repository[], declared: readonly DeclaredAccess[], known: readonly string[]): string[] {
  const hosts = [...new Set(githubSources(office, references, declared, known).map((source) => httpsHost(source.url) ?? ""))];

  if (office.git?.credentials !== "gh" || hosts.length > 0) return hosts;

  return known.length > 0 ? [...known] : ["github.com"];
}

/**
 * The GitHub hosts the office uses: its sources' hosts. An office that shares the login without
 * such a source uses the hosts gh has accounts for, else github.com.
 */
export const githubHosts = Effect.fn("github.githubHosts")(function* (office: Office, references: readonly Repository[], declared: readonly DeclaredAccess[]) {
  return hostsOf(office, references, declared, yield* ghHosts());
});

export const planGithub = Effect.fn("github.planGithub")(function* (office: Office, references: readonly Repository[], declared: readonly DeclaredAccess[] = []) {
  const known = yield* ghHosts();
  const onGithub = githubSources(office, references, declared, known);
  const reads = yield* reachAll(onGithub.map((source) => source.url), { anonymous: true });
  const unreadable = onGithub.filter((_, index) => !reads[index].ok);

  return { hosts: hostsOf(office, references, declared, known), private: unreadable, pushes: onGithub.filter((source) => source.pushes), needed: office.git?.credentials === "gh" || unreadable.length > 0 } satisfies GithubPlan;
});

const Status = Schema.fromJsonString(Schema.Struct({
  hosts: Schema.Record(
    Schema.String,
    Schema.Array(Schema.Struct({ state: Schema.String, error: Schema.optionalKey(Schema.String), active: Schema.Boolean, login: Schema.optionalKey(Schema.String) })),
  ),
}));

/** The active account gh has for a host: whether it works (and gh's error). */
export type Login = { state: string; error?: string; account: string | undefined };

type GhEnvironment = { GH_NO_UPDATE_NOTIFIER: string; GH_PROMPT_DISABLED?: string; GH_PATH?: string };

/** What gh's environment adds to this process's; prompts only for `gh auth login`, which the user answers. */
const ghEnvironment = Effect.fnUntraced(function* (gh: InstalledTool, { prompts = false } = {}) {
  const fs = yield* FileSystem.FileSystem;
  const link = yield* plain(() => ghLink());
  // GH_PATH is the program `gh auth setup-git` names in git config: the stable link office keeps to
  // the office's gh, not the versioned install behind it, which an upgrade replaces.
  const linked = yield* fs.exists(link).pipe(Effect.orElseSucceed(() => false));
  const env: GhEnvironment = { GH_NO_UPDATE_NOTIFIER: "1" };

  if (!prompts) env.GH_PROMPT_DISABLED = "1";

  if (linked) env.GH_PATH = link;
  else if (gh.path.includes("/")) env.GH_PATH = gh.path;

  return env;
});

/** The host's login for `host`; `--json` never includes the token and always exits 0. */
export const ghLogin = Effect.fn("github.ghLogin")(function* (gh: InstalledTool, host: string) {
  const result = yield* run(gh.path, ["auth", "status", "--json", "hosts", "--hostname", host], { timeout: 60_000, env: yield* ghEnvironment(gh) });

  if (result.status !== 0) return undefined;

  const status = yield* Schema.decodeUnknownEffect(Status)(result.stdout, openDecodeOptions).pipe(Effect.orElseSucceed(() => undefined));
  const entry = status?.hosts[host]?.find((candidate) => candidate.active);

  return entry === undefined ? undefined : ({ state: entry.state, error: entry.error, account: entry.login } satisfies Login);
});

/** Why the host's login for a host doesn't work, or undefined when it does. */
export function loginProblem(login: Login | undefined): string | undefined {
  if (login === undefined) return "not logged in";

  return login.state === "success" ? undefined : `gh can't use the login of ${login.account ?? "its account"} (${login.error ?? login.state})`;
}

/** The credential helper git on this host uses for https://<host>, the last one configured. */
export const gitHelper = Effect.fn("github.gitHelper")(function* (host: string) {
  const result = yield* run("git", ["config", "--get-urlmatch", "credential.helper", `https://${host}`]);

  return result.status === 0 ? result.stdout.trim() || undefined : undefined;
});

/** The executable a credential helper runs when it is gh's (`!<gh> auth git-credential`), else undefined. */
function ghHelperExecutable(helper: string | undefined): string | undefined {
  const match = /^!\s*(?:'([^']+)'|"([^"]+)"|(\S+))\s+auth\s+git-credential\s*$/.exec(helper ?? "");

  return match?.[1] ?? match?.[2] ?? match?.[3];
}

/** Whether a credential helper is gh's, with an executable that runs. */
export const isGhHelper = Effect.fn("github.isGhHelper")(function* (helper: string | undefined) {
  const executable = ghHelperExecutable(helper);

  return executable !== undefined && (yield* run(executable, ["--version"], { timeout: 30_000 })).status === 0;
});

function loginCommand(host: string): string[] {
  return ["auth", "login", "--hostname", host, "--git-protocol", "https", "--web"];
}

/** A browser login is the user's: gh gets the terminal, and ends with its exit status (1 when it didn't start). */
const interactiveLogin = Effect.fnUntraced(function* (gh: InstalledTool, host: string) {
  const env = yield* ghEnvironment(gh, { prompts: true });

  return yield* Effect.scoped(Effect.gen(function* () {
    const child = yield* ChildProcess.make(gh.path, loginCommand(host), { env, extendEnv: true, detached: false, stdin: "inherit", stdout: "inherit", stderr: "inherit" });

    return Number(yield* child.exitCode);
  })).pipe(Effect.catchTag("PlatformError", () => Effect.succeed(1)));
});

/** A question to the user on a terminal, as setup puts it; undefined without one. */
type Ask = ((text: string) => Promise<string>) | undefined;

/**
 * The GitHub step of `office setup`. office.yaml's `git.credentials: gh` declares that the office
 * uses the host's gh login and authorizes what that needs; without it, the step only asks to add
 * it, interactively, when a source doesn't read without a login. Resumable: it inspects gh, the
 * login and git's helper each run, and returns the office re-read.
 */
export const githubStep = Effect.fn("github.githubStep")(function* (office: Office, plan: GithubPlan, ask: Ask) {
  let current = office;

  if (office.git?.credentials !== "gh") {
    const readers = plan.pushes.filter((source) => !plan.private.includes(source));

    if (plan.private.length === 0) {
      if (readers.length > 0) yield* plain(() => say(`${readers.map((source) => source.what).join(", ")} reads without a login, but agents can't push to it without one; to use your gh login, add \`credentials: gh\` under \`git:\` in office.yaml and rerun office setup`, "GitHub: "));

      return office;
    }

    const reasons = plan.private.map((source) => `${source.what} doesn't read without a login`).join("; ");
    const guidance = `${reasons}. To use your GitHub login through gh, add \`credentials: gh\` under \`git:\` in office.yaml and rerun office setup, or list only sources that read without a login`;

    if (ask === undefined) return yield* new OfficeError({ message: guidance });

    yield* plain(() => say(`GitHub (${plan.hosts.join(", ")}): ${reasons}`));
    yield* plain(() => say(`Setting up GitHub uses one gh login made on this host: gh as git's HTTPS credential helper (gh auth setup-git, which writes your global git config).`));

    if ((yield* plainPromise(() => ask("Set up GitHub and record git.credentials: gh in office.yaml? [yes/no]"))) !== "yes") return yield* new OfficeError({ message: guidance });

    current = yield* plain(() => updateConfig(office, [[["git", "credentials"], "gh"]]));
    yield* plain(() => say("recorded git.credentials: gh in office.yaml (review and commit it)", "GitHub: "));
  }

  const recorded = current;
  const gh = yield* plain(() => officeTool(recorded, "gh"));

  if (gh === undefined) return yield* new OfficeError({ message: "office.yaml uses GitHub through gh (git.credentials: gh), but gh isn't installed on this host: rerun office setup --install-deps, which installs the office package's gh, or install gh on PATH" });

  for (const host of plan.hosts) {
    const login = yield* ghLogin(gh, host);
    const problem = login?.state !== "success" ? loginProblem(login) : undefined;

    if (problem === undefined) {
      yield* plain(() => say(`logged in to ${host} as ${login?.account ?? "?"}`, "GitHub: "));
      continue;
    }

    const command = `gh ${loginCommand(host).join(" ")}`;

    // A browser login needs a person: setup runs it in their terminal, or stops with the command.
    if (ask === undefined) return yield* new OfficeError({ message: `GitHub: ${host}: ${problem}. Logging in needs you in a browser: run ${command} in a terminal, then rerun office setup` });

    const what = `${host}: ${problem}; logging in with ${command}`;
    // The live display pauses while gh has the terminal.
    const runLogin = Effect.runPromiseWith(yield* Effect.context<FileSystem.FileSystem | ChildProcessSpawner.ChildProcessSpawner>());
    const status = yield* plainPromise(() => inherit(what, () => runLogin(interactiveLogin(gh, host))));
    const after = yield* ghLogin(gh, host);

    if (status !== 0 || after?.state !== "success") return yield* new OfficeError({ message: `gh auth login didn't complete for ${host}; rerun office setup` });
  }

  for (const host of plan.hosts) {
    if (yield* isGhHelper(yield* gitHelper(host))) continue;

    yield* plain(() => say(`making git on this host use gh for https://${host} (gh auth setup-git, which writes your global git config)`, "GitHub: "));
    yield* plain(() => progress(`gh auth setup-git --hostname ${host}`));

    const args = ["auth", "setup-git", "--hostname", host];
    const result = yield* run(gh.path, args, { env: yield* ghEnvironment(gh) });

    if (result.status !== 0) return yield* new CommandFailed([gh.path, ...args], result);

    const helper = yield* gitHelper(host);

    if (!(yield* isGhHelper(helper))) return yield* new OfficeError({ message: `gh auth setup-git ran, but git's helper for https://${host} is ${helper ?? "unset"}; fix your git config and rerun office setup` });

    yield* plain(() => say(`git uses ${helper} for https://${host}`, "GitHub: "));
  }

  yield* plain(() => say("ready", "GitHub: "));

  return current;
});

/** Why git can't read a source, from its error and what is known of the host's login. */
function cause(error: string, loggedIn: boolean | undefined): string {
  const text = error.toLowerCase();
  const lines = error.split("\n").map((line) => line.replace(/^(fatal|remote|error):\s*/, "").trim()).filter((line) => line !== "");

  if (text.includes("saml") || text.includes(" sso")) return `the organization requires SSO authorization for gh's token (${lines.find((line) => /saml|sso/i.test(line)) ?? "SSO"}); authorize it in GitHub's settings, then rerun`;

  if (/could not read username|terminal prompts disabled|authentication failed|invalid username or (password|token)/.test(text)) {
    return loggedIn === true ? "the login was rejected, or git isn't using gh for this host" : "not logged in to this host";
  }

  if (/repository .*not found|not found/.test(text)) return "no access with this login, or it doesn't exist";

  return lines.at(-1) ?? "git ls-remote failed";
}

/**
 * Reads every declared source with this host's git credentials, as sync will; returns one line
 * per source that doesn't read, with the likely cause.
 */
export const unreachableSources = Effect.fn("github.unreachableSources")(function* (office: Office, references: readonly Repository[], declared: readonly DeclaredAccess[]) {
  const gh = yield* plain(() => officeTool(office, "gh"));
  const all = sources(office, references, declared);
  const reads = yield* reachAll(all.map((source) => source.url));

  const lines = yield* Effect.forEach(all, (source, index) => Effect.gen(function* () {
    const result = reads[index];

    if (result.ok) return [];

    const host = httpsHost(source.url);
    const loggedIn = host === undefined || gh === undefined ? undefined : (yield* ghLogin(gh, host))?.state === "success";

    return [redactUrl(`${source.what} (${source.url}): ${cause(result.error, loggedIn)}`)];
  }));

  return lines.flat();
});
