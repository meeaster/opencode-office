// GitHub for an office, over HTTPS through gh: which declared sources are on a GitHub host and
// whether they read without a login, and the host's gh login and git wiring. gh is one of the
// office package's tools. One login, made on the host, serves cloning, agents and cron jobs.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { Schema } from "effect";
import { parse } from "yaml";

import { redactUrl } from "../sdk/redact-url.ts";
import { git } from "./git.ts";
import { ghLink, officeTool } from "./features/tools/host-tools.ts";
import { type InstalledTool } from "./features/tools/mise-bootstrap.ts";
import { clones } from "./layout.ts";
import type { DeclaredAccess } from "./loader/access.ts";
import { type Office, OfficeError, type Repository, updateConfig } from "./office.ts";
import { decode, openDecodeOptions } from "./parse.ts";
import { looseStruct } from "./schema.ts";
import { inherit, progress, say, stream } from "./report/index.ts";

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

/** gh's configuration folder on this host, chosen as gh chooses it. */
export function ghConfigDir(): string {
  return process.env.GH_CONFIG_DIR ?? join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "gh");
}

const Hosts = Schema.NullishOr(Schema.Record(Schema.String, Schema.NullishOr(looseStruct({}))));

/** The hosts the host's gh has an account for, from the names in its hosts.yml. */
export function ghHosts(): string[] {
  const path = join(ghConfigDir(), "hosts.yml");

  if (!existsSync(path)) return [];

  let document;

  try {
    document = parse(readFileSync(path, "utf8"));
  } catch {
    return [];
  }

  const result = decode(Hosts, document);

  return result.ok ? Object.keys(result.value ?? {}) : [];
}

/** The host of an HTTPS URL; undefined for SSH, local paths and other schemes. */
function httpsHost(url: string): string | undefined {
  if (!/^https:\/\//i.test(url)) return undefined;

  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

/** Whether git reads `url`; with `anonymous`, without any credential helper. Never prompts. */
async function reach(url: string, { anonymous = false } = {}) {
  const result = await stream("git", [...(anonymous ? ["-c", "credential.helper="] : []), "ls-remote", url, "HEAD"], {
    timeout: 60_000,
    line: () => {},
    // No terminal prompt, and no Git Credential Manager window either.
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" },
  });

  return { ok: result.status === 0, error: result.stderr };
}

/** Reads each source at once, without blocking; one result per source, in order. */
function reachAll(urls: string[], options: { anonymous?: boolean } = {}) {
  return Promise.all(urls.map((url) => reach(url, options)));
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

/** The sources on a GitHub host: github.com, or a host the host's gh has an account for. */
function githubSources(office: Office, references: readonly Repository[], declared: readonly DeclaredAccess[]): Source[] {
  const known = ghHosts();

  return sources(office, references, declared).filter((source) => {
    const host = httpsHost(source.url);

    return host !== undefined && (host === "github.com" || known.includes(host));
  });
}

/**
 * The GitHub hosts the office uses: its sources' hosts. An office that shares the login without
 * such a source uses the hosts gh has accounts for, else github.com.
 */
export function githubHosts(office: Office, references: readonly Repository[], declared: readonly DeclaredAccess[]): string[] {
  const hosts = [...new Set(githubSources(office, references, declared).map((source) => httpsHost(source.url) ?? ""))];

  if (office.git?.credentials !== "gh" || hosts.length > 0) return hosts;

  const known = ghHosts();

  return known.length > 0 ? known : ["github.com"];
}

export async function planGithub(office: Office, references: readonly Repository[], declared: readonly DeclaredAccess[] = []): Promise<GithubPlan> {
  const onGithub = githubSources(office, references, declared);
  const reads = await reachAll(onGithub.map((source) => source.url), { anonymous: true });
  const unreadable = onGithub.filter((_, index) => !reads[index].ok);

  return { hosts: githubHosts(office, references, declared), private: unreadable, pushes: onGithub.filter((source) => source.pushes), needed: office.git?.credentials === "gh" || unreadable.length > 0 };
}

const Status = Schema.Struct({
  hosts: Schema.Record(
    Schema.String,
    Schema.Array(Schema.Struct({ state: Schema.String, error: Schema.optionalKey(Schema.String), active: Schema.Boolean, login: Schema.optionalKey(Schema.String) })),
  ),
});

/** The active account gh has for a host: whether it works (and gh's error). */
export type Login = { state: string; error?: string; account: string | undefined };

/** gh's environment; prompts only for `gh auth login`, which the user answers. */
function ghEnvironment(gh: InstalledTool, { prompts = false } = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, GH_NO_UPDATE_NOTIFIER: "1" };

  if (!prompts) env.GH_PROMPT_DISABLED = "1";

  // GH_PATH is the program `gh auth setup-git` names in git config: the stable link office keeps to
  // the office's gh, not the versioned install behind it, which an upgrade replaces.
  if (existsSync(ghLink())) env.GH_PATH = ghLink();
  else if (gh.path.includes("/")) env.GH_PATH = gh.path;

  return env;
}

/** The host's login for `host`; `--json` never includes the token and always exits 0. */
export function ghLogin(gh: InstalledTool, host: string): Login | undefined {
  let output;

  try {
    output = execFileSync(gh.path, ["auth", "status", "--json", "hosts", "--hostname", host], { encoding: "utf8", timeout: 60_000, stdio: ["ignore", "pipe", "pipe"], env: ghEnvironment(gh) });
  } catch {
    return undefined;
  }

  let document;

  try {
    document = JSON.parse(output);
  } catch {
    return undefined;
  }

  const result = decode(Status, document, openDecodeOptions);
  const entry = result.ok ? result.value.hosts[host]?.find((candidate) => candidate.active) : undefined;

  return entry === undefined ? undefined : { state: entry.state, error: entry.error, account: entry.login };
}

/** Why the host's login for a host doesn't work, or undefined when it does. */
export function loginProblem(login: Login | undefined): string | undefined {
  if (login === undefined) return "not logged in";

  return login.state === "success" ? undefined : `gh can't use the login of ${login.account ?? "its account"} (${login.error ?? login.state})`;
}

/** The credential helper git on this host uses for https://<host>, the last one configured. */
export function gitHelper(host: string): string | undefined {
  try {
    return git(["config", "--get-urlmatch", "credential.helper", `https://${host}`]) || undefined;
  } catch {
    return undefined;
  }
}

/** Whether a credential helper is gh's, with an executable that runs. */
export function isGhHelper(helper: string | undefined): boolean {
  const match = /^!\s*(?:'([^']+)'|"([^"]+)"|(\S+))\s+auth\s+git-credential\s*$/.exec(helper ?? "");
  const executable = match?.[1] ?? match?.[2] ?? match?.[3];

  return executable !== undefined && spawnSync(executable, ["--version"], { stdio: "ignore", timeout: 30_000 }).status === 0;
}

function loginCommand(host: string): string[] {
  return ["auth", "login", "--hostname", host, "--git-protocol", "https", "--web"];
}

type Ask = ((text: string) => Promise<string>) | undefined;

/**
 * The GitHub step of `office setup`. office.yaml's `git.credentials: gh` declares that the office
 * uses the host's gh login and authorizes what that needs; without it, the step only asks to add
 * it, interactively, when a source doesn't read without a login. Resumable: it inspects gh, the
 * login and git's helper each run, and returns the office re-read.
 */
export async function githubStep(office: Office, plan: GithubPlan, ask: Ask): Promise<Office> {
  let current = office;

  if (office.git?.credentials !== "gh") {
    const readers = plan.pushes.filter((source) => !plan.private.includes(source));

    if (plan.private.length === 0) {
      if (readers.length > 0) say(`${readers.map((source) => source.what).join(", ")} reads without a login, but agents can't push to it without one; to use your gh login, add \`credentials: gh\` under \`git:\` in office.yaml and rerun office setup`, "GitHub: ");

      return office;
    }

    const reasons = plan.private.map((source) => `${source.what} doesn't read without a login`).join("; ");
    const guidance = `${reasons}. To use your GitHub login through gh, add \`credentials: gh\` under \`git:\` in office.yaml and rerun office setup, or list only sources that read without a login`;

    if (ask === undefined) throw new OfficeError(guidance);

    say(`GitHub (${plan.hosts.join(", ")}): ${reasons}`);
    say(`Setting up GitHub uses one gh login made on this host: gh as git's HTTPS credential helper (gh auth setup-git, which writes your global git config).`);

    if ((await ask("Set up GitHub and record git.credentials: gh in office.yaml? [yes/no]")) !== "yes") throw new OfficeError(guidance);

    current = updateConfig(office, [[["git", "credentials"], "gh"]]);
    say("recorded git.credentials: gh in office.yaml (review and commit it)", "GitHub: ");
  }

  const gh = officeTool(current, "gh");

  if (gh === undefined) throw new OfficeError("office.yaml uses GitHub through gh (git.credentials: gh), but gh isn't installed on this host: rerun office setup --install-deps, which installs the office package's gh, or install gh on PATH");

  for (const host of plan.hosts) {
    const login = ghLogin(gh, host);
    const problem = login?.state !== "success" ? loginProblem(login) : undefined;

    if (problem === undefined) {
      say(`logged in to ${host} as ${login?.account ?? "?"}`, "GitHub: ");
      continue;
    }

    const command = `gh ${loginCommand(host).join(" ")}`;

    // A browser login needs a person: setup runs it in their terminal, or stops with the command.
    if (ask === undefined) throw new OfficeError(`GitHub: ${host}: ${problem}. Logging in needs you in a browser: run ${command} in a terminal, then rerun office setup`);

    const what = `${host}: ${problem}; logging in with ${command}`;
    // A browser login is the user's: gh gets the terminal, with any live display paused.
    const result = await inherit(what, () => spawnSync(gh.path, loginCommand(host), { stdio: "inherit", env: ghEnvironment(gh, { prompts: true }) }));
    const after = ghLogin(gh, host);

    if (result.status !== 0 || after?.state !== "success") throw new OfficeError(`gh auth login didn't complete for ${host}; rerun office setup`);
  }

  for (const host of plan.hosts.filter((candidate) => !isGhHelper(gitHelper(candidate)))) {
    say(`making git on this host use gh for https://${host} (gh auth setup-git, which writes your global git config)`, "GitHub: ");
    progress(`gh auth setup-git --hostname ${host}`);
    execFileSync(gh.path, ["auth", "setup-git", "--hostname", host], { stdio: ["ignore", "pipe", "pipe"], env: ghEnvironment(gh) });

    if (!isGhHelper(gitHelper(host))) throw new OfficeError(`gh auth setup-git ran, but git's helper for https://${host} is ${gitHelper(host) ?? "unset"}; fix your git config and rerun office setup`);

    say(`git uses ${gitHelper(host)} for https://${host}`, "GitHub: ");
  }

  say("ready", "GitHub: ");

  return current;
}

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
export async function unreachableSources(office: Office, references: readonly Repository[], declared: readonly DeclaredAccess[]): Promise<string[]> {
  const gh = officeTool(office, "gh");
  const all = sources(office, references, declared);
  const reads = await reachAll(all.map((source) => source.url));

  return all.flatMap((source, index) => {
    const result = reads[index];

    if (result.ok) return [];

    const host = httpsHost(source.url);
    const loggedIn = host === undefined || gh === undefined ? undefined : ghLogin(gh, host)?.state === "success";

    return [redactUrl(`${source.what} (${source.url}): ${cause(result.error, loggedIn)}`)];
  });
}
