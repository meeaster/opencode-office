import { Console, Effect, FileSystem, Option, Redacted, Ref, Schema, Stream } from "effect";
import { Command, Flag } from "effect/cli";
import { ChildProcess } from "effect/process";
import { join } from "node:path";

import type { DesiredProject } from "../desired.ts";
import { bootstrapOffice, commitIdentity } from "../features/setup/bootstrap.ts";
import { publishProject } from "./publication.ts";
import { replayProject } from "../typed-publication/replay.ts";
import { requireSharedPolicy } from "../runtime-policy.ts";
import { precheckTools } from "../features/tools/host.ts";
import { requireResolutions } from "../resolutions.ts";
import { githubStep, planGithub, unreachableSources } from "../github.ts";
import { machineFolders } from "../features/machine/paths.ts";
import { hostLayout } from "../features/tools/sfw.ts";
import { sourceLine } from "../features/machine/host-env.ts";
import { globalConfD } from "../features/mise-integration/machine-files.ts";
import { planServer, queueStaleRestart, restartStaleServer, serverUnit, staleServer } from "../features/opencode/host-server.ts";
import type { ServerPlan } from "../features/opencode/host-server.ts";
import { hostIdentity, hostTool, onboardHostTools, requireOfficeTool, secretsTools } from "../features/tools/host-tools.ts";
import type { Completed } from "../typed-publication/record.ts";
import { onboardPackages } from "../lifecycle-inputs.ts";
import type { Gathered } from "../gather.ts";
import { claim, consentCommand, grantConsent, ownedElsewhere } from "../features/machine/record.ts";
import { requireServerConsent, writeServerUnit } from "../features/opencode/server-units.ts";
import { executorEnvFile, OfficeError, readEnvFile } from "../office.ts";
import type { Office } from "../office.ts";
import { say, terminalAsk } from "../report/index.ts";
import type { Ask, NextStep, Reporter, Stage } from "../report/index.ts";
import { encrypt, initializeIdentity } from "../../packages/secrets/store.ts";
import { prepareSecrets } from "../../packages/secrets/owner.ts";
import { emailPattern } from "../schema.ts";
import { fromPackage } from "../office-error.ts";
import { configureStartup, interactiveShell, startupLine } from "../features/machine/shell-startup.ts";
import { offerRestart, systemStep, verifySystems } from "../features/mise-integration/system-setup.ts";
import { check } from "./check/run.ts";
import { setupServiceFiles } from "../features/compose/package-services.ts";
import { composeFiles, prepareAppliedUp, startExecutor, up } from "./compose.ts";
import { executorPort } from "../lib/env.ts";
import { bootstrapExecutor } from "./executor.ts";
import { finishSync, syncClones } from "./sync.ts";
import { commandProject, OfficeFlag, VerboseFlag, withReporter } from "./invocation.ts";

type SetupOptions = {
  ownerEmail?: string;
  generateAgeKey: boolean;
  installDeps?: boolean;
  manageMachine?: boolean;
  /** Plain output: print every subprocess line, and git's progress. */
  verbose?: boolean;
};

const exists = (path: string) => Effect.gen(function* () {
  return yield* (yield* FileSystem.FileSystem).exists(path);
}).pipe(Effect.mapError(error => new OfficeError({ message: error.message })));

/** Fails unless `tool` runs on the host with `args` and exits 0. */
const requireTool = Effect.fnUntraced(function* (tool: string, args: ReadonlyArray<string> = ["--version"]) {
  const status = yield* Effect.scoped(Effect.gen(function* () {
    const child = yield* ChildProcess.make(tool, args, { stdin: "ignore", stdout: "ignore", stderr: "ignore", detached: false });

    return Number(yield* child.exitCode);
  })).pipe(Effect.orElseSucceed(() => 1));

  if (status !== 0) {
    return yield* new OfficeError({ message: `install/enable ${tool} on the host first; see README.md prerequisites. No Node/npm runtime is needed` });
  }
});

export const requireDocker = Effect.fn("setup.requireDocker")(function* (files: ReadonlyArray<string>) {
  if (files.length) {
    yield* requireTool("docker", ["info"]);
    yield* requireTool("docker", ["compose", "version"]);
    yield* requireTool("docker", ["buildx", "version"]);
  }
});

/** With consent only: this machine's age identity, created if missing, and a .sops.yaml naming it if the office has none. */
const ageIdentity = Effect.fnUntraced(function* (office: Office) {
  const keygen = yield* requireOfficeTool(office, "age-keygen");
  const { recipient, sopsConfig } = yield* fromPackage(initializeIdentity(office.dir, yield* hostIdentity(office), keygen));

  yield* say(`Public age recipient: ${recipient}`);

  if (sopsConfig === "preserved") {
    yield* say("Existing .sops.yaml preserved. An authorized host must enroll this public recipient and run sops updatekeys on every selected encrypted file.");
  }
});

/** A question setup can't go on without: on a terminal a prompt, otherwise setup stops, naming the options. */
const question = Effect.fnUntraced(function* (ask: Ask | undefined, text: string) {
  if (ask === undefined) {
    return yield* new OfficeError({ message: `${text} Rerun interactively or supply the documented setup options; no prompt was opened` });
  }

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
export const setup = Effect.fn("setup.setup")(function* (project: DesiredProject, options: SetupOptions, reporter: Reporter, queued: Ref.Ref<ServerPlan | undefined>) {
  const { office, access } = project;
  const ask = yield* terminalAsk;

  // Tools: what setup needs on this machine, then the office's pinned tools.
  let stage = yield* reporter.stage("Tools", { key: "tools" });

  yield* stage.detail("checking package resolutions");
  yield* requireResolutions(office, project.gather, "sync");
  const files = yield* composeFiles(office, yield* setupServiceFiles(office, project.gather));
  yield* stage.detail(files.length ? "checking docker, docker compose, docker buildx and git" : "checking git");
  yield* requireDocker(files);
  yield* requireTool("git");

  yield* stage.detail("checking which sources read without a login");
  const github = yield* planGithub(office, access);
  yield* stage.detail("checking the office's tools");
  const secured = yield* bootstrapOffice(office, ask, options.ownerEmail !== undefined);
  const ownerFile = secured.secrets?.executor_owner;
  const hasToken = (yield* readEnvFile(executorEnvFile(office))).EXECUTOR_TOKEN;
  const missingOwner = ownerFile !== undefined && !(yield* exists(join(office.dir, ownerFile)));
  let email = options.ownerEmail;

  if (!hasToken && missingOwner && email === undefined) {
    if (!reporter.interactive) {
      return yield* new OfficeError({ message: "Executor owner email: rerun interactively or supply --owner-email <email>" });
    }

    email = yield* reporter.ask({ kind: "text", message: "Executor owner email (it signs you in to the dashboard)", validate: (value) => (emailPattern.test(value) ? undefined : "An email address, like you@example.com") });
  }

  let generate = options.generateAgeKey;
  if (!generate && missingOwner && !(yield* exists(join(office.dir, ".sops.yaml")))) {
    const answer = yield* question(ask, "Executor bootstrap needs SOPS/age. Generate a host age identity and public .sops.yaml (--generate-age-key)? [yes/no]");
    if (answer !== "yes") {
      return yield* new OfficeError({ message: "setup paused; configure .sops.yaml with authorized age recipients, then rerun (or use --generate-age-key to consent)" });
    }
    generate = true;
  }

  yield* onboardHostTools(secured, options.installDeps === true, ask);
  yield* stage.done(files.length ? "docker, git and the office's tools" : "git and the office's tools");

  // Git and GitHub: the commit identity, then a GitHub login only when explicitly configured.
  stage = yield* reporter.stage("Git and GitHub", { key: "git" });
  yield* say(commitIdentity(secured), "Git identity: ");
  yield* stage.detail("checking Git credentials");
  yield* githubStep(secured, github, ask);
  yield* stage.detail("reading every source with this machine's git credentials");
  const unreachable = yield* unreachableSources(secured, access);
  if (unreachable.length > 0) {
    return yield* new OfficeError({ message: `These sources don't read on this host, so nothing was cloned:\n${unreachable.map(line => `  - ${line}`).join("\n")}\nFix access or edit office.ts, then rerun office setup` });
  }

  yield* stage.done(secured.git?.credentials === "gh" ? "GitHub through gh" : "native Git credentials");

  stage = yield* reporter.stage("Secrets", { key: "secrets" });
  if (generate) {
    yield* ageIdentity(secured);
  }

  if (missingOwner) {
    yield* stage.detail("checking this machine can encrypt and decrypt");

    // Prove both recipient encryption and this host's identity before starting any service.
    const probe = yield* fromPackage(encrypt(secured.dir, ownerFile, Redacted.make('{"readiness":"office setup"}'), yield* requireOfficeTool(secured, "sops")));

    if (!(yield* sopsDecrypts(secured, probe))) {
      return yield* new OfficeError({ message: `SOPS recovery is not ready for ${ownerFile}; enroll this host's public age recipient on an authorized host first` });
    }
  } else if (ownerFile !== undefined) {
    yield* stage.detail(`decrypting ${ownerFile}`);
  }

  yield* fromPackage(prepareSecrets(secured.dir, ownerFile, secretsTools(secured), emailPattern, { allowMissingOwner: true }));
  yield* stage.done(ownerFile === undefined ? "the office's Executor key" : `SOPS and age ready for ${ownerFile}`);

  // This machine: consent to write outside the office folder.
  stage = yield* reporter.stage("This machine", { key: "machine" });
  const manage = yield* machineConsent(secured, options.manageMachine === true, ask);
  if (!manage && office.opencode) {
    yield* requireServerConsent(office);
  }
  const shell = manage ? (yield* interactiveShell()) ?? "manual" : "";

  yield* stage.done((yield* claim(secured)).kind === "ours" ? `managed by office ${secured.name}` : "not managed by this office");

  stage = yield* reporter.stage("Repositories and packages", { key: "repos" });
  const changes = yield* publishProject(project, project.fingerprintBefore, {
    packagesOnly: false, verbose: options.verbose, stage, refreshClones: syncClones(office, stage).pipe(Effect.map(result => result.changes)),
  });
  yield* finishSync(stage, changes);

  const { office: applied, gather, record } = yield* replayProject(project.installation, "up");
  const { office: resolved, packages } = yield* prepareAppliedUp(record, gather);
  yield* requireSharedPolicy(office, record, packages.packages);
  const tools = yield* precheckTools(resolved, packages, { upgrade: false });
  if (tools.failures.length) {
    return yield* new OfficeError({ message: tools.failures.join("\n") });
  }
  yield* finishSetup({ ...applied, secrets: secured.secrets }, packages, record, shell, email, reporter, queued);
});

const finishSetup = Effect.fn("setup.finishSetup")(function* (office: Office, gathered: Gathered, record: Completed, shell: string, ownerEmail: string | undefined, reporter: Reporter, queued: Ref.Ref<ServerPlan | undefined>) {
  const ask = yield* terminalAsk;

  // System packages: before office up installs tools, some of which build against them.
  const stage = yield* reporter.stage("System packages", { key: "system" });

  const mise = yield* hostTool("mise");
  let instructions = shell === "manual" ? "manual" : "";
  if (shell === "zsh" || shell === "bash") {
    const provider = gathered.packages.find(item => item.claims.startup?.shell === shell);
    const path = provider?.claims.startup && join(provider.dir, provider.claims.startup.script);
    if (yield* configureStartup(shell, mise, ask, path)) {
      instructions = path ? startupLine(path) : "manual";
    }
  }
  const outcome = yield* systemStep(office, gathered.packages, { mise, ask });

  yield* stage.done(outcome === "applied" ? "applied" : outcome === "deferred" ? "not applied" : undefined);

  const start = Effect.gen(function* () {
    yield* startExecutor(office);
    yield* bootstrapExecutor(office, ownerEmail);
    return yield* up(record.office, { gathered, appliedRecord: record });
  });
  const verify = (stage: Stage) => Effect.gen(function* () {
    yield* stage.detail("running the packages' system checks");

    const verified = yield* verifySystems(office, gathered.packages);

    for (const line of verified.lines) {
      yield* stage.note(`System check: ${line}`);
    }

    const managed = office.opencode !== undefined;
    const plan = managed ? yield* planServer(office) : undefined;
    // An accepted restart applies the unit definition plain up held first, as office up --upgrade would.
    const restart = plan === undefined ? undefined : yield* offerRestart(ask, {
      stale: () => staleServer(office, plan),
      restart: stale => writeServerUnit(office, plan, { upgrade: true }).pipe(Effect.andThen(restartStaleServer(office, plan, stale))),
    });

    if (restart === "queue" && plan !== undefined) {
      yield* Ref.set(queued, plan);
    }

    // office check prints its own report; it gets the terminal as it is.
    const checked = yield* stage.inherit("office check", check(record.office, undefined, false, gathered));

    if (!verified.ok) {
      yield* stage.fail("a package's system check failed");

      return yield* new OfficeError({ message: "a package's system check failed (above); fix it and rerun office setup" });
    }

    if (!checked) {
      yield* stage.fail("office check found problems");

      return yield* new OfficeError({ message: "setup checks need attention; fix the reported issues and rerun office setup" });
    }
  });
  yield* setupServices(reporter, record.packages, instructions, start, verify);
});

export const setupServices = Effect.fn("setup.services")(function* <E, R, E2, R2>(
  reporter: Reporter, bindings: Completed["packages"], instructions: string,
  start: Effect.Effect<Effect.Success<ReturnType<typeof up>>, E, R>,
  verify: (stage: Stage) => Effect.Effect<void, E2, R2>,
) {
  const services = yield* reporter.stage("Services", { key: "services" });
  const { office, packages, summary } = yield* start;
  const packageSteps = yield* onboardPackages(office, packages, bindings, reporter);
  yield* services.done(summary);

  const stage = yield* reporter.stage("Checks", { key: "checks" });
  yield* verify(stage);
  yield* stage.done("office check passed");
  yield* reporter.finish(yield* setupNextSteps(office, instructions, packageSteps));
});

/** Applies the held unit definition and queues the restart in a job of its own, which closes a terminal inside the server. */
const queuedRestart = Effect.fnUntraced(function* (office: Office, plan: ServerPlan) {
  yield* Console.log("OpenCode: restarting now in a job of its own; this terminal closes with the server. Reconnect, then run office check");
  yield* writeServerUnit(office, plan, { upgrade: true });
  yield* queueStaleRestart(office, plan);
});

/** What setup says when everything checked out: what only the user can do next. */
const setupNextSteps = Effect.fnUntraced(function* (office: Office, shell: string, packageSteps: ReadonlyArray<string>) {
  const steps: Array<NextStep> = [
    {
      title: "Next steps",
      items: [
        ...(office.opencode === undefined ? [] : [{ label: "Pair your browser or the OpenCode app with Executor", value: "office pair" }]),
        ...packageSteps.map(label => ({ label })),
        { label: "Executor dashboard", value: `http://localhost:${yield* executorPort}` },
        ...(office.opencode === undefined ? [] : [{ label: "Connect a model provider in OpenCode (provider logins are yours)", value: "/connect, then /models" }]),
      ],
    },
  ];

  if (shell && shell !== "manual") {
    steps.push({ title: "Your shell", items: [{ label: "Use this line once in .zshrc in place of separate mise activation:", value: shell }] });
  } else if (shell) {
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
  const firewall = office.socketFirewall ? `, and the wrappers that run npm, pnpm, pip, uv, cargo and mise installs through Socket Firewall, in ${hostLayout(yield* machineFolders, "").root}` : "";
  const server = office.opencode === undefined ? "" : ` It also enables ${serverUnit(office)} for OpenCode.`;
  const confD = yield* globalConfD();
  const { envFile, machineRecord: record } = yield* machineFolders;

  return `Office ${office.name} manages this machine: it links its machine.mise.toml and the packages' setup in .office/mise/ into ${confD} as office-${office.name}-…toml, so its tools apply in every folder (without the links they apply nowhere), and writes ${envFile}, the environment your shell and agents share${firewall}.${server} It lists each file it writes in ${record}, changes no file it didn't write, and never edits your shell's startup files; office sync --release-machine removes them all. Allow it? [yes/no]`;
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

export const setupCommand = Command.make(
  "setup",
  {
    ownerEmail: Flag.String("owner-email").pipe(Flag.withMetavar("email"), Flag.withSchema(Schema.String.check(Schema.isPattern(emailPattern, { message: "expected an email address, like you@example.com" }))), Flag.withDescription("the Executor owner's dashboard email; consent to saving the login in the encrypted default store when no path is declared"), Flag.optional),
    generateAgeKey: Flag.Boolean("generate-age-key").pipe(Flag.withoutNegation, Flag.withDescription("consent to creating a host age identity and a public .sops.yaml"), Flag.withDefault(false)),
    installDeps: Flag.Boolean("install-deps").pipe(
      Flag.withoutNegation,
      Flag.withDescription("authorize host mise/SOPS/age (and gh) installs and updates, using exact stable releases at least 3d old"),
      Flag.withDefault(false),
    ),
    manageMachine: Flag.Boolean("manage-machine").pipe(
      Flag.withoutNegation,
      Flag.withDescription("let the office link machine.mise.toml and its packages' tools into mise's global conf.d, as interactive setup asks; it never covers the system packages the office declares, which setup installs through mise only on a yes in a terminal"),
      Flag.withDefault(false),
    ),
  },
  ({ ownerEmail, generateAgeKey, installDeps, manageMachine }) => Effect.gen(function* () {
    const project = yield* commandProject;
    const verbose = yield* VerboseFlag;
    const options = { ownerEmail: Option.getOrUndefined(ownerEmail), generateAgeKey, installDeps, manageMachine, verbose };

    const queued = yield* Ref.make<ServerPlan | undefined>(undefined);
    const finished = yield* Effect.exit(withReporter("setup", project.office, reporter => setup(project, options, reporter, queued), { verbose }));
    const plan = yield* Ref.get(queued);
    if (plan !== undefined) {
      yield* queuedRestart(project.office, plan);
    }
    return yield* finished;
  }),
).pipe(
  Command.withDescription("guide resumable onboarding (explicit consent to create a host identity). Declare Git identity and optional gh credentials in office.ts"),
  Command.withShortDescription("guide resumable onboarding (explicit consent to create a host identity)"),
  Command.withGlobalFlags([OfficeFlag, VerboseFlag]),
);
