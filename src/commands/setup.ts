import * as BunServices from "@effect/platform-bun/BunServices";
import { isFailure } from "../lib/change.ts";
import { Console, Effect, FileSystem, Option, Redacted, Ref, Result, Stream } from "effect";
import { Command, Flag } from "effect/cli";
import { ChildProcess } from "effect/process";
import { join } from "node:path";

import { git } from "../git.ts";
import { githubStep, planGithub, unreachableSources } from "../github.ts";
import { installHook } from "../features/machine/hook.ts";
import { machineFolders } from "../features/machine/paths.ts";
import { hostLayout } from "../features/tools/sfw.ts";
import { sourceLine } from "../features/machine/host-env.ts";
import { globalConfD } from "../features/mise-integration/machine-files.ts";
import { planServer, queueStaleRestart, restartStaleServer, type ServerPlan, serverUnit, staleServer } from "../features/opencode/host-server.ts";
import { hostIdentity, hostTool, onboardHostTools, requireOfficeTool, secretsTools } from "../features/tools/host-tools.ts";
import { appliedReferences } from "../features/references/applied-references.ts";
import { gatherPackages, problemText } from "../gather.ts";
import { claim, consentCommand, grantConsent, ownedElsewhere } from "../features/machine/record.ts";
import { writeServerUnit } from "../features/opencode/server-units.ts";
import { executorEnvFile, type Office, OfficeError, readEnvFile, updateConfig } from "../office.ts";
import { type Ask, type NextStep, type Reporter, say, terminalAsk } from "../report/index.ts";
import { decrypt, encrypt, initializeIdentity } from "../../packages/secrets/store.ts";
import { prepareSecrets } from "../../packages/secrets/owner.ts";
import { emailPattern } from "../schema.ts";
import { fromPackage } from "../office-error.ts";
import { configureStartup, interactiveShell } from "../features/machine/shell-startup.ts";
import { offerRestart, systemStep, verifySystems } from "../features/mise-integration/system-setup.ts";
import { check } from "./check/run.ts";
import { startExecutor, up } from "./compose.ts";
import { executorPort } from "../lib/env.ts";
import { bootstrapExecutor } from "./executor.ts";
import { summarize, sync } from "./sync.ts";
import { runReader } from "../loader/installed/reader.ts";
import { declaredAccess } from "../loader/access.ts";
import { commandOffice, inReader, OfficeFlag, VerboseFlag, withReporter } from "./invocation.ts";

type SetupOptions = {
  ownerEmail?: string;
  generateAgeKey: boolean;
  installDeps?: boolean;
  manageMachine?: boolean;
  /** Plain output: print every subprocess line, and git's progress. */
  verbose?: boolean;
};

/** Whether `path` exists, as existsSync answers: an error reading it reads as no. */
const exists = (path: string) => Effect.gen(function* () {
  return yield* (yield* FileSystem.FileSystem).exists(path);
}).pipe(Effect.orElseSucceed(() => false));

/** Fails unless `tool` runs on the host with `args` and exits 0. */
const requireTool = Effect.fnUntraced(function* (tool: string, args: readonly string[] = ["--version"]) {
  const status = yield* Effect.scoped(Effect.gen(function* () {
    const child = yield* ChildProcess.make(tool, args, { stdin: "ignore", stdout: "ignore", stderr: "ignore", detached: false });

    return Number(yield* child.exitCode);
  })).pipe(Effect.orElseSucceed(() => 1));

  if (status !== 0) return yield* new OfficeError({ message: `install/enable ${tool} on the host first; see README.md prerequisites. No Node/npm runtime is needed` });
});

/** With consent only: this machine's age identity, created if missing, and a .sops.yaml naming it if the office has none. */
const ageIdentity = Effect.fnUntraced(function* (office: Office) {
  const keygen = yield* requireOfficeTool(office, "age-keygen");
  const { recipient, sopsConfig } = yield* fromPackage(initializeIdentity(office.dir, yield* hostIdentity(office), keygen));

  yield* say(`Public age recipient: ${recipient}`);

  if (sopsConfig === "preserved") yield* say("Existing .sops.yaml preserved. An authorized host must enroll this public recipient and run sops updatekeys on every selected encrypted file.");
});

/** A question setup can't go on without: on a terminal a prompt, otherwise setup stops, naming the options. */
const question = Effect.fnUntraced(function* (ask: Ask | undefined, text: string) {
  if (ask === undefined) return yield* new OfficeError({ message: `${text} Rerun interactively or supply the documented setup options; no prompt was opened` });

  return yield* ask(text);
});

/**
 * Whether this host's age identity decrypts what SOPS encrypted to the office's recipients: SOPS
 * reads the encrypted `probe` on its stdin, with no file named, and its output is dropped, so no
 * plaintext is written anywhere.
 */
const sopsDecrypts = Effect.fnUntraced(function* (office: Office, probe: string) {
  const sops = yield* requireOfficeTool(office, "sops");

  return yield* Effect.scoped(Effect.gen(function* () {
    const child = yield* ChildProcess.make(sops, ["decrypt", "--input-type", "json", "--output-type", "json"], {
      cwd: office.dir, stdin: Stream.make(new TextEncoder().encode(probe)), stdout: "ignore", stderr: "ignore", detached: false,
    });

    return Number(yield* child.exitCode) === 0;
  })).pipe(Effect.orElseSucceed(() => false));
});

/**
 * No wizard completion marker: each run inspects files, API state and the real services. Each of
 * its stages reports through `reporter`; a stage that fails stops setup there.
 */
export const setup = Effect.fn("setup.setup")(function* (initial: Office, options: SetupOptions, reporter: Reporter) {
  let office = initial;
  const ask = yield* terminalAsk;

  // Tools: what setup needs on this machine, then the office's pinned tools.
  let stage = yield* reporter.stage("Tools", { key: "tools" });

  yield* stage.detail("checking docker, docker compose, docker buildx and git");
  yield* requireTool("docker", ["info"]);
  yield* requireTool("docker", ["compose", "version"]);
  yield* requireTool("docker", ["buildx", "version"]);
  yield* requireTool("git");

  yield* stage.detail("checking the office's tools");
  const tooled = office;
  yield* onboardHostTools(tooled, options.installDeps === true, ask);
  yield* stage.done("docker, git and the office's tools");

  // Secrets: the age identity and the Executor owner secret.
  stage = yield* reporter.stage("Secrets", { key: "secrets" });

  if (options.generateAgeKey) yield* ageIdentity(tooled);

  // An office with a token needs no new secrets configuration. Bootstrap does need portable
  // owner persistence; opt in without replacing unrelated YAML or any existing source.
  const hasToken = (yield* readEnvFile(executorEnvFile(tooled))).EXECUTOR_TOKEN;

  if (office.secrets?.executor_owner === undefined && !hasToken) {
    if (!(yield* exists(join(office.dir, ".sops.yaml")))) {
      const answer = options.generateAgeKey ? "yes" : yield* question(ask, "Executor bootstrap needs SOPS/age. Generate a host age identity and public .sops.yaml? [yes/no]");

      if (answer !== "yes") return yield* new OfficeError({ message: "setup paused; configure .sops.yaml with authorized age recipients, then rerun (or use --generate-age-key to consent)" });

      yield* stage.detail("generating the age identity");
      yield* ageIdentity(tooled);
    }

    office = yield* updateConfig(tooled, [[["secrets", "executor_owner"], "secrets/executor-owner.enc.json"]]);
  }

  const secured = office;
  const ownerFile = secured.secrets?.executor_owner;

  if (ownerFile !== undefined && !(yield* exists(join(secured.dir, ownerFile)))) {
    yield* stage.detail("checking this machine can encrypt and decrypt");

    // Prove both recipient encryption and this host's identity before starting any service.
    const probe = yield* fromPackage(encrypt(secured.dir, ownerFile, Redacted.make('{"readiness":"office setup"}'), yield* requireOfficeTool(secured, "sops")));

    if (!(yield* sopsDecrypts(secured, probe))) return yield* new OfficeError({ message: `SOPS recovery is not ready for ${ownerFile}; enroll this host's public age recipient on an authorized host first` });
  } else if (ownerFile !== undefined) {
    yield* stage.detail(`decrypting ${ownerFile}`);
    yield* fromPackage(decrypt(secured.dir, ownerFile, yield* secretsTools(secured)));
  }

  yield* fromPackage(prepareSecrets(secured.dir, ownerFile, secretsTools(secured), emailPattern, { allowMissingOwner: true }));
  yield* stage.done(ownerFile === undefined ? "the office's Executor key" : `SOPS and age ready for ${ownerFile}`);

  // Git and GitHub: the commit identity, then a GitHub login only if sources need one.
  stage = yield* reporter.stage("Git and GitHub", { key: "git" });
  // Anonymous reads of the sources, before any login: the GitHub step below asks for one only when needed.
  yield* stage.detail("checking which sources read without a login");

  // Read once, from office.yaml's settings now: the access packages declare is known before any clone.
  const declared = yield* packageAccess(secured);
  const references = yield* applied(secured);
  const github = yield* planGithub(secured, references, declared);

  const identified = yield* commitIdentity(secured, ask);
  yield* stage.detail("checking the GitHub login");
  office = yield* githubStep(identified, github, ask);
  const configured = office;
  yield* stage.done([configured.git?.name === undefined ? "no commit identity" : `commits as ${configured.git.name} <${configured.git.email}>`, configured.git?.credentials === "gh" ? "GitHub through gh" : "no GitHub login needed"].join(" · "));

  // This machine: consent to write outside the office folder.
  stage = yield* reporter.stage("This machine", { key: "machine" });
  let shell = yield* machineConsent(configured, options.manageMachine === true, ask);
  const detected = yield* interactiveShell();

  if (shell && detected) {
    const mise = yield* hostTool("mise");

    shell = yield* configureStartup(detected, mise, ask);
  }

  yield* stage.done((yield* claim(configured)).kind === "ours" ? `managed by office ${configured.name}` : "not managed by this office");

  // Repositories and packages: the sources and packages office.yaml declares, the skills package's Git sources among them.
  stage = yield* reporter.stage("Repositories and packages", { key: "repos" });
  // A login alone proves nothing: read every source as sync will, before cloning starts.
  yield* stage.detail("reading every source with this machine's git credentials");

  const current = yield* applied(configured);
  const unreachable = yield* unreachableSources(configured, current, declared);

  if (unreachable.length > 0) {
    return yield* new OfficeError({ message: `these sources don't read on this host, so nothing was cloned:\n${unreachable.map((line) => `  - ${line}`).join("\n")}\nFix them or office.yaml, then rerun office setup` });
  }

  const changes = yield* sync(configured, { stage, verbose: options.verbose === true });

  if (changes.some(isFailure)) {
    yield* stage.fail(summarize(changes));

    return yield* new OfficeError({ message: "sync failed; fix the reported source and rerun office setup" });
  }

  yield* stage.detail("installing the pre-commit hook");

  const hook = yield* installHook(configured);

  if (hook !== undefined) yield* stage.note(hook);

  yield* stage.done(summarize(changes));

  const status = yield* runReader(configured.dir, ["--finish-setup", configured.dir, shell ? "shell" : "", options.ownerEmail ?? "", options.verbose ? "verbose" : ""]);

  if (status !== 0) return yield* new OfficeError({ message: "setup did not complete with the installed package set" });
});

/** The repositories selected packages declare; a declaration that fails stops setup before anything is cloned. */
const packageAccess = Effect.fnUntraced(function* (office: Office) {
  const { sources, problems } = yield* declaredAccess(office);

  if (problems.length) return yield* new OfficeError({ message: `these packages' access declarations failed, so nothing was cloned:\n${problems.map((line) => `  - ${line}`).join("\n")}\nFix them or office.yaml, then rerun office setup` });

  return sources;
});

/** The references the last sync applied, or office.yaml's own before the first: what setup plans GitHub access and reads for. */
const applied = Effect.fnUntraced(function* (office: Office) {
  const references = yield* appliedReferences(office.dir, office);

  if (Result.isFailure(references)) return yield* new OfficeError({ message: references.failure.join("\n") });

  return references.success;
});

/**
 * The reader that finishes setup gathers once for its system setup, system checks and office check.
 * A restart the user queued is left in `queued` for `finishSetupReader` to run after the reporter.
 */
const finishSetup = Effect.fn("setup.finishSetup")(function* (office: Office, shell: boolean, ownerEmail: string | undefined, reporter: Reporter, queued: Ref.Ref<ServerPlan | undefined>) {
  const ask = yield* terminalAsk;
  const gathered = yield* gatherPackages(office, { machine: true });

  if (!gathered.complete) return yield* new OfficeError({ message: `packages didn't load: ${gathered.problems.map(problemText).join("; ") || [...gathered.unread].join(", ")}; fix them, run office sync, then rerun office setup` });
  const hasToken = (yield* readEnvFile(executorEnvFile(office))).EXECUTOR_TOKEN;
  const ownerFile = office.secrets?.executor_owner;

  // System packages: before office up installs tools, some of which build against them.
  let stage = yield* reporter.stage("System packages", { key: "system" });

  const mise = yield* hostTool("mise");
  const outcome = yield* systemStep(office, gathered.packages, { mise, ask });

  yield* stage.done(outcome === "applied" ? "applied" : outcome === "deferred" ? "not applied" : undefined);

  // Services: Executor, then the managed OpenCode server, if any.
  stage = yield* reporter.stage("Services", { key: "services" });

  let email = ownerEmail;

  if (!hasToken && ownerFile !== undefined && !(yield* exists(join(office.dir, ownerFile))) && email === undefined) {
    if (!reporter.interactive) return yield* new OfficeError({ message: "Executor owner email: Rerun interactively or supply the documented setup options; no prompt was opened" });

    email = yield* reporter.ask({ kind: "text", message: "Executor owner email (it signs you in to the dashboard)", validate: (value) => (value.includes("@") ? undefined : "An email address, like you@example.com") });
  }

  yield* startExecutor(office);
  yield* bootstrapExecutor(office, email);
  yield* stage.done(yield* up(office, { gathered }));

  // Checks: package system checks, the OpenCode restart offer, then office check.
  stage = yield* reporter.stage("Checks", { key: "checks" });
  yield* stage.detail("running the packages' system checks");

  const verified = yield* verifySystems(office, gathered.packages);

  for (const line of verified.lines) yield* stage.note(`System check: ${line}`);

  const managed = office.opencode.managed !== undefined;
  const plan = managed ? yield* planServer(office) : undefined;
  // An accepted restart applies the unit definition plain up held first, as office up --upgrade would.
  const restart = plan === undefined ? undefined : yield* offerRestart(ask, {
    stale: () => staleServer(office, plan),
    restart: stale => writeServerUnit(office, plan, { upgrade: true }).pipe(Effect.andThen(restartStaleServer(office, plan, stale))),
  });

  if (restart === "queue" && plan !== undefined) yield* Ref.set(queued, plan);

  // office check prints its own report; it gets the terminal as it is.
  const checked = yield* stage.inherit("office check", check(office, undefined, false, gathered));

  if (!verified.ok) {
    yield* stage.fail("a package's system check failed");

    return yield* new OfficeError({ message: "a package's system check failed (above); fix it and rerun office setup" });
  }

  if (!checked) {
    yield* stage.fail("office check found problems");

    return yield* new OfficeError({ message: "setup checks need attention; fix the reported issues and rerun office setup" });
  }

  yield* stage.done("office check passed");
  yield* reporter.finish(yield* nextSteps(office, shell));
});

/** Applies the held unit definition and queues the restart in a job of its own, which closes a terminal inside the server. */
const queuedRestart = Effect.fnUntraced(function* (office: Office, plan: ServerPlan) {
  yield* Console.log("OpenCode: restarting now in a job of its own; this terminal closes with the server. Reconnect, then run office check");
  yield* writeServerUnit(office, plan, { upgrade: true });
  yield* queueStaleRestart(office, plan);
});

/**
 * The reader setup's first process starts to finish it, with its own reporter. A queued restart
 * runs last, after everything the reporter shows, even when setup stops.
 */
export function finishSetupReader(office: Office, shell: boolean, ownerEmail: string | undefined, verbose: boolean) {
  return Effect.gen(function* () {
    const queued = yield* Ref.make<ServerPlan | undefined>(undefined);
    const finished = yield* Effect.exit(withReporter("setup", office, reporter => finishSetup(office, shell, ownerEmail, reporter, queued), { verbose }));
    const plan = yield* Ref.get(queued);

    if (plan !== undefined) yield* queuedRestart(office, plan);

    return yield* finished;
  });
}

/** What setup says when everything checked out: what only the user can do next. */
const nextSteps = Effect.fnUntraced(function* (office: Office, shell: boolean) {
  const steps: NextStep[] = [
    {
      title: "Next steps",
      items: [
        { label: "Pair your browser or the OpenCode app with Executor", value: "office pair" },
        { label: "Executor dashboard", value: `http://localhost:${yield* executorPort}` },
        { label: "Connect a model provider in OpenCode (provider logins are yours)", value: "/connect, then /models" },
      ],
    },
  ];

  if (shell) {
    const envFile = (yield* machineFolders).envFile;
    const line = yield* sourceLine();

    steps.push({
      title: "Your shell",
      items: [
        { label: `For bash or zsh, enable mise in the interactive startup file (eval "$(mise activate bash)" or eval "$(mise activate zsh)"). Source ${envFile} after activation so the office wrappers come first. Keep existing lines if already configured:` },
        { label: "", value: line },
      ],
    });
  }

  return steps;
});

const consentQuestion = Effect.fnUntraced(function* (office: Office) {
  const firewall = office.socketFirewall ? `, Socket Firewall (sfw) and its wrappers for npm, pnpm, pip, uv, cargo and mise in ${hostLayout(yield* machineFolders, "").root}` : "";
  const server = office.opencode.managed === undefined ? "" : ` It also enables ${serverUnit(office)} for OpenCode.`;
  const confD = yield* globalConfD();
  const { envFile, machineRecord: record } = yield* machineFolders;

  return `Office ${office.name} runs OpenCode on this machine, so it manages the machine: it links its machine.toml and the packages' setup in .office/mise/ into ${confD} as office-${office.name}-…toml, so its tools apply in every folder (without the links they apply nowhere), and writes ${envFile}, the environment your shell and agents share${firewall}.${server} It lists each file it writes in ${record}, changes no file it didn't write, and never edits your shell's startup files; office sync --release-machine removes them all. Allow it? [yes/no]`;
});

/**
 * An office manages its machine, writing files outside its folder (links in mise's global
 * conf.d), only once the user says yes: here, or with --manage-machine unattended. The yes is the
 * machine record itself, which names this office; without it sync writes nothing there and says
 * so. Refusing or skipping goes on with setup. Succeeds with whether the office manages the
 * machine, so setup's closing steps include the shell line.
 */
const machineConsent = Effect.fnUntraced(function* (office: Office, granted: boolean, ask: Ask | undefined) {
  const current = yield* claim(office);

  if (current.kind === "other") {
    const recordPath = (yield* machineFolders).machineRecord;

    yield* say(`${ownedElsewhere(current.record, recordPath)}`, "Machine: ");

    return false;
  }

  const message = `office ${office.name} now manages this machine; office sync links its tools into ${yield* globalConfD()} and records them in ${(yield* machineFolders).machineRecord}`;

  if (current.kind === "ours" || granted) {
    const said = yield* grantConsent(office, message);

    yield* say(said, "Machine: ");

    return true;
  }

  const answer = ask === undefined ? "unattended" : yield* question(ask, yield* consentQuestion(office));

  if (answer === "yes") {
    const said = yield* grantConsent(office, message);

    yield* say(said, "Machine: ");

    return true;
  }

  yield* say(`office ${office.name} writes nothing outside its folder, so its tools apply only inside it; to allow it later, run ${consentCommand}`, "Machine: ");

  return false;
});

/** The host's global git setting `key`, or undefined when it has none or git can't say. */
const globalGit = (key: string) => git(["config", "--global", "--get", key]).pipe(Effect.map(value => value || undefined), Effect.orElseSucceed(() => undefined));

/**
 * The office's commit identity, `git.name` and `git.email` in office.yaml: kept when set, else
 * offered from the host's global git identity when interactive and saved there. Never invented.
 */
const commitIdentity = Effect.fnUntraced(function* (office: Office, ask: Ask | undefined) {
  if (office.git?.name !== undefined) {
    const { name, email } = office.git;

    yield* say(`${name} <${email}> (office.yaml)`, "Git identity: ");

    return office;
  }

  let name: string | undefined;
  let email: string | undefined;

  if (ask !== undefined) {
    const [hostName, hostEmail] = [yield* globalGit("user.name"), yield* globalGit("user.email")];
    const answer = hostName !== undefined && hostEmail !== undefined ? yield* ask(`Commit as ${hostName} <${hostEmail}> (this host's git identity) in this office's jobs? It is saved to office.yaml. [yes/no/other]`) : "other";

    if (answer === "yes") [name, email] = [hostName, hostEmail];
    else if (answer === "other") {
      name = (yield* ask("Commit name for this office (blank to skip):")) || undefined;
      email = name === undefined ? undefined : (yield* ask("Commit email:")) || undefined;
    }
  }

  if (name === undefined || email === undefined) {
    yield* say("none in office.yaml, so upgrade-tools commits as office cron and other commits use git's own config. To set one, add `name` and `email` under `git:` in office.yaml", "Git identity: ");

    return office;
  }

  const [chosenName, chosenEmail] = [name, email];
  const updated = yield* updateConfig(office, [[["git", "name"], chosenName], [["git", "email"], chosenEmail]]);

  yield* say(`saved ${chosenName} <${chosenEmail}> to office.yaml (review and commit it)`, "Git identity: ");

  return updated;
});

export const setupCommand = Command.make(
  "setup",
  {
    ownerEmail: Flag.String("owner-email").pipe(Flag.withMetavar("email"), Flag.withDescription("the Executor owner's email, which signs you in to the dashboard"), Flag.optional),
    generateAgeKey: Flag.Boolean("generate-age-key").pipe(Flag.withoutNegation, Flag.withDescription("consent to creating a host age identity and a public .sops.yaml"), Flag.withDefault(false)),
    installDeps: Flag.Boolean("install-deps").pipe(
      Flag.withoutNegation,
      Flag.withDescription("authorize host mise/SOPS/age (and gh) installs and updates, using exact stable releases at least 3d old"),
      Flag.withDefault(false),
    ),
    manageMachine: Flag.Boolean("manage-machine").pipe(
      Flag.withoutNegation,
      Flag.withDescription("let the office link machine.toml and its packages' tools into mise's global conf.d, as interactive setup asks; it never covers the system packages the office declares, which setup installs through mise only on a yes in a terminal"),
      Flag.withDefault(false),
    ),
  },
  ({ ownerEmail, generateAgeKey, installDeps, manageMachine }) => inReader(Effect.gen(function* () {
    const office = yield* commandOffice;
    const verbose = yield* VerboseFlag;
    const options = { ownerEmail: Option.getOrUndefined(ownerEmail), generateAgeKey, installDeps, manageMachine, verbose };

    yield* withReporter("setup", office, reporter => setup(office, options, reporter), { verbose });
  })),
).pipe(
  Command.withDescription("guide resumable onboarding (explicit consent to create a host identity). office.yaml's git block declares the commit identity and GitHub (credentials: gh)"),
  Command.withShortDescription("guide resumable onboarding (explicit consent to create a host identity)"),
  Command.withGlobalFlags([OfficeFlag, VerboseFlag]),
);
