// Where the shared tools meet the office's commands.
//
// - Sync, before it publishes a package set: a tool whose recorded desired release no longer serves
//   it (none yet, below a raised minimum, or off the owner's hold) gets an eligible one recorded in
//   office.lock, with one native batch plan behind Socket Firewall. Nothing is installed or
//   activated, and a sync whose tools are all served asks mise nothing. While the office's Socket
//   Firewall can't run (office up hasn't installed it yet, office.yaml turns it off, or the file
//   isn't the one office installed), a tool with no release yet waits, and a recorded release that
//   no longer serves stops the sync: no package set is published against it.
// - Up: checks what it can before starting any service (checkTools), then records what is still
//   missing the same way, installs what is missing and, with --upgrade, stages every change before
//   switching any (src/features/tools/apply.ts).
//
// Each operation runs one mise, the exact version the office pins, by its real absolute path, for
// its registry, planning and staging (officeMise), and runs it for planning and staging only behind
// the office's own Socket Firewall: never bare, whatever office.yaml says. It hands an isolated mise
// run the node and pnpm the host's own toolchain resolves, by their folders.
import { dirname } from "node:path";

import { Effect } from "effect";

import type { Gathered, GatheredPackage } from "../../gather.ts";
import { plain } from "../../lib/plain.ts";
import { hostLayout, hostWrappers } from "./sfw.ts";
import { miseShims } from "../machine/paths.ts";
import { claim } from "../machine/record.ts";
import { fileState } from "../machine/owned-files.ts";
import { type Office, OfficeError } from "../../office.ts";
import { lockFile } from "../../versions.ts";
import { type Application, applyTools, checkTools, liveReleases, stagingNeeded } from "./apply.ts";
import { runCommand } from "./process.ts";
import { type AttestedMise, miseRegistry, officeMise } from "./registry.ts";
import { planTools, type Run, type SelectionInputs, selectTools, type ToolSelection, unmetTools } from "./selection.ts";

/** Runs a command with exactly the environment given and returns its status and output. */
export function spawnRun(): Run {
  return (argv, { cwd, env }) => runCommand(argv, { cwd, env });
}

/** The runtimes an isolated mise run needs from the host, such as npm tools' node and pnpm. */
const runtimeCommands = ["node", "pnpm"];

const miseWhich = Effect.fnUntraced(function* (office: Pick<Office, "dir">, mise: string, env: Readonly<Record<string, string | undefined>>, command: string) {
  const result = yield* runCommand([mise, "which", command], { cwd: office.dir, timeout: 60_000, env: { ...env, MISE_AUTO_INSTALL: "0" } });
  const resolved = result.stdout.trim();

  // mise doesn't resolve it here otherwise.
  return result.status === 0 && resolved.startsWith("/") ? resolved : undefined;
});

function onPath(env: Readonly<Record<string, string | undefined>>, skip: readonly string[], command: string): string | undefined {
  const path = (env.PATH ?? "").split(":").filter(dir => dir !== "" && !skip.includes(dir)).join(":");

  return Bun.which(command, { PATH: path }) ?? undefined;
}

/**
 * The folder of each runtime as the host's own toolchain resolves it for the office: mise's choice
 * in the office's folder under the caller's config, else the first on PATH outside mise's shims and
 * the office's Socket Firewall wrappers, which aren't runtimes.
 * A runtime the host has neither way is left out; an install that needs it then fails, naming it.
 */
export const runtimeFolders = Effect.fn("host.runtimeFolders")(function* (office: Pick<Office, "dir">, mise: string, env: Readonly<Record<string, string | undefined>>) {
  const skip = [miseShims(), hostWrappers()];
  const found = yield* Effect.forEach(runtimeCommands, command => miseWhich(office, mise, env, command).pipe(Effect.map(resolved => resolved ?? onPath(env, skip, command))));

  return [...new Set(found.flatMap(file => file ?? []).map(file => dirname(file)))];
});

/** The operation's one mise (`officeMise`), failing with why there is none at the office's pin. */
function attestedMise(find: () => AttestedMise) {
  return Effect.try({ try: find, catch: error => new OfficeError({ message: error instanceof Error ? error.message : String(error) }) });
}

/** What an operation on the shared tools runs: its one mise, attested, and the command and inputs it gives selection and staging. */
export type ToolsRun = { mise: AttestedMise; inputs: Pick<SelectionInputs, "mise" | "registry" | "runtimes">; runtimes: string[] };

/** The operation's protected mise, or why there is none: the office's Socket Firewall can't run it. */
export type Firewalled = { ok: true; tools: ToolsRun } | { ok: false; reason: string };

/**
 * The operation's one mise (officeMise) behind the office's Socket Firewall: refused while the
 * firewall is off in office.yaml, or isn't the copy office installed (missing, changed, or a file
 * the office's machine record doesn't list). Planning and staging never run mise without it.
 */
export const firewalledMise = Effect.fn("host.firewalledMise")(function* (office: Office, env: Readonly<Record<string, string | undefined>> = process.env, attested?: AttestedMise) {
  const mise = attested ?? (yield* attestedMise(() => officeMise(office)));
  const { sfw } = hostLayout(mise.path);

  if (!office.tools.socketFirewall) return { ok: false, reason: `Socket Firewall is off for this office (sfw enabled: false in office.yaml), and office selects and installs shared tools only behind it; turn it on, then run office up` } satisfies Firewalled;
  const current = yield* plain(() => claim(office));
  const installed = current.kind === "ours" ? current.record.files.find(file => file.path === sfw) : undefined;

  if (installed === undefined || (yield* plain(() => fileState(installed))) !== "present") return { ok: false, reason: `Socket Firewall at ${sfw} isn't the copy office installed (missing, changed or not in the machine record), and office selects and installs shared tools only behind it; run office up, which installs it` } satisfies Firewalled;
  const runtimes = yield* runtimeFolders(office, mise.path, env);

  return { ok: true, tools: { mise, runtimes, inputs: { registry: () => miseRegistry(mise.path), runtimes, mise: [sfw, mise.path] } } } satisfies Firewalled;
});

/** The line naming what an operation ran mise with, for its output. */
export function attestation({ mise, runtimes }: Pick<ToolsRun, "mise" | "runtimes">): string {
  return `shared tools: mise ${mise.version} at ${mise.path}; runtimes from ${runtimes.length ? runtimes.join(", ") : "nowhere on this host"}`;
}

/** A run, and whether it was called. */
type Counted = { run: Run; used: () => boolean };

/** `run`, and whether it was called. */
function counted(run: Run): Counted {
  let calls = 0;

  return { run: (argv, options) => Effect.suspend(() => (calls++, run(argv, options))), used: () => calls > 0 };
}

/** Plans a desired release for each tool whose recorded one no longer serves it. */
export const planUnmet = Effect.fn("host.planUnmet")(function* (office: Office, packages: readonly GatheredPackage[], { run = spawnRun(), env = process.env }: { run?: Run; env?: Readonly<Record<string, string | undefined>> } = {}) {
  let attested: AttestedMise | undefined;
  const mise = () => (attested ??= officeMise(office));
  const unmet = yield* unmetTools(office, packages, () => miseRegistry(mise().path));

  if (unmet.length === 0) return { ok: true, lines: [] } satisfies ToolSelection;
  const firewalled = yield* firewalledMise(office, env, yield* attestedMise(mise));

  if (!firewalled.ok) {
    const recorded = unmet.filter(tool => tool.recorded !== undefined);

    if (recorded.length > 0) return { ok: false, lines: recorded.map(tool => `FAILED ${lockFile} records tool ${tool.name} ${tool.recorded}, which no longer serves its packages, and no other is selected: ${firewalled.reason}, then office sync`) } satisfies ToolSelection;

    return { ok: true, lines: [`not selecting releases of tool ${unmet.map(tool => tool.name).join(", ")} yet: ${firewalled.reason}`] } satisfies ToolSelection;
  }

  const selection: ToolSelection = yield* planTools(office, packages, { ...firewalled.tools.inputs, run, env, unmet: true });

  selection.lines.unshift(attestation(firewalled.tools));

  return selection;
});

/** Up's checks before any service starts: what applying would refuse from this machine's files alone (checkTools). */
export const precheckTools = Effect.fn("host.precheckTools")(function* (office: Office, gathered: Pick<Gathered, "packages">, { upgrade }: { upgrade: boolean }) {
  return yield* checkTools(office, gathered.packages, { upgrade, releases: liveReleases });
});

/** Up's part: records what is still missing, then installs, and with `upgrade` switches, the shared tools. */
export const reconcileTools = Effect.fn("host.reconcileTools")(function* (office: Office, gathered: Pick<Gathered, "packages">, { upgrade, run = spawnRun(), env = process.env }: { upgrade: boolean; run?: Run; env?: Readonly<Record<string, string | undefined>> }) {
  const firewalled = yield* firewalledMise(office, env);

  if (!firewalled.ok) {
    const idle = (yield* unmetTools(office, gathered.packages)).length === 0 && !(yield* stagingNeeded(office, gathered.packages, { upgrade, releases: liveReleases }));

    return (idle ? { ok: true, lines: [] } : { ok: false, lines: [`FAILED ${firewalled.reason}; no shared tool was selected, installed or switched`] }) satisfies Application;
  }

  const { tools } = firewalled;
  const calls = counted(run);
  const recorded = yield* selectTools(office, gathered.packages, { ...tools.inputs, run: calls.run, env, unmet: true });
  const applied: Application = recorded.ok ? yield* applyTools(office, gathered.packages, { ...tools.inputs, run: calls.run, env, upgrade, releases: liveReleases }) : recorded;
  const lines = recorded.ok ? [...recorded.lines, ...applied.lines] : recorded.lines;

  return { ok: applied.ok, lines: calls.used() ? [attestation(tools), ...lines] : lines } satisfies Application;
});
