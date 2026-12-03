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
// Each operation runs one mise, the exact version the office applied, by its real absolute path, for
// its registry, planning and staging (officeMise), and runs it for planning and staging only behind
// the office's own Socket Firewall: never bare, whatever office.yaml says. It hands an isolated mise
// run the node and pnpm the host's own toolchain resolves, by their folders.
import { dirname } from "node:path";

import { Effect, Predicate, Schema } from "effect";

import type { Gathered, GatheredPackage } from "../../gather.ts";
import { path as pathVariable } from "../../lib/env.ts";
import { hostLayout, hostWrappers } from "./sfw.ts";
import { machineFolders } from "../machine/paths.ts";
import { claim } from "../machine/record.ts";
import { fileState } from "../machine/owned-files.ts";
import { OfficeError } from "../../office.ts";
import type { Office } from "../../office.ts";
import { lockFile } from "../../versions.ts";
import { applyTools, checkTools, stagingNeeded } from "./apply.ts";
import type { Application } from "./apply.ts";
import { Mise } from "./mise/mise.ts";
import type { MiseOperations } from "./mise/mise.ts";
import { miseRegistry, officeMise } from "./registry.ts";
import type { AttestedMise } from "./registry.ts";
import { planTools, selectTools, unmetTools } from "./selection.ts";
import type { SelectionInputs, ToolSelection } from "./selection.ts";

/** The runtimes an isolated mise run needs from the host, such as npm tools' node and pnpm. */
const runtimeCommands = ["node", "pnpm"];

function onPath(path: string, skip: ReadonlyArray<string>, command: string): string | undefined {
  return Bun.which(command, { PATH: path.split(":").filter(dir => dir !== "" && !skip.includes(dir)).join(":") }) ?? undefined;
}

/**
 * The folder of each runtime as the host's own toolchain resolves it for the office: mise's choice
 * in the office's folder under the caller's config, else the first on PATH outside mise's shims and
 * the office's Socket Firewall wrappers, which aren't runtimes.
 * A runtime the host has neither way is left out; an install that needs it then fails, naming it.
 */
export const runtimeFolders = Effect.fn("host.runtimeFolders")(function* (office: Pick<Office, "dir">, mise: string) {
  const folders = yield* machineFolders;
  const service = yield* Mise;
  const skip = [folders.miseShims, hostWrappers(folders)];
  const path = yield* pathVariable;
  const found = yield* Effect.forEach(runtimeCommands, command => service.resolve(mise, office.dir, command).pipe(Effect.map(resolved => resolved ?? onPath(path, skip, command))));

  return [...new Set(found.flatMap(file => file ?? []).map(file => dirname(file)))];
});

/** What an operation on the shared tools runs: its one mise, attested, and the command and inputs it gives selection and staging. */
export type ToolsRun = { mise: AttestedMise; inputs: SelectionInputs; runtimes: Array<string> };

/** Why an operation on the shared tools runs no mise: the office's Socket Firewall can't run it. */
export class FirewallMissing extends Schema.TaggedError<FirewallMissing>()("FirewallMissing", { reason: Schema.String }) {}

/**
 * The operation's one mise (officeMise) behind the office's Socket Firewall: refused while the
 * firewall is off in office.yaml, or isn't the copy office installed (missing, changed, or a file
 * the office's machine record doesn't list). Planning and staging never run mise without it.
 */
export const firewalledMise = Effect.fn("host.firewalledMise")(function* (office: Office, attested?: AttestedMise) {
  const mise = attested ?? (yield* officeMise(office));
  const { sfw } = hostLayout(yield* machineFolders, mise.path);

  if (!office.tools.socketFirewall) {
    return yield* new FirewallMissing({ reason: `Socket Firewall is off for this office (sfw enabled: false in office.yaml), and office selects and installs shared tools only behind it; turn it on, then run office up` });
  }
  const current = yield* claim(office);
  const installed = current.kind === "ours" ? current.record.files.find(file => file.path === sfw) : undefined;

  if (installed === undefined || (yield* fileState(installed)) !== "present") {
    return yield* new FirewallMissing({ reason: `Socket Firewall at ${sfw} isn't the copy office installed (missing, changed or not in the machine record), and office selects and installs shared tools only behind it; run office up, which installs it` });
  }
  const runtimes = yield* runtimeFolders(office, mise.path);

  return { mise, runtimes, inputs: { registry: miseRegistry(mise.path), runtimes, mise: { argv: [sfw, mise.path] } } } satisfies ToolsRun;
});

/** The line naming what an operation ran mise with, for its output. */
export function attestation({ mise, runtimes }: Pick<ToolsRun, "mise" | "runtimes">): string {
  return `shared tools: mise ${mise.version} at ${mise.path}; runtimes from ${runtimes.length ? runtimes.join(", ") : "nowhere on this host"}`;
}

/** `mise`, calling `ran` whenever it runs an isolated mise, which planning and staging do. */
function counting(mise: MiseOperations, ran: () => void): MiseOperations {
  const counted = <A extends Array<unknown>, B, E>(operation: (...args: A) => Effect.Effect<B, E>) => (...args: A) => Effect.suspend(() => {
    ran();

    return operation(...args);
  });

  return { ...mise, listsRelease: counted(mise.listsRelease), plan: counted(mise.plan), installExact: counted(mise.installExact), where: counted(mise.where), toolExecutable: counted(mise.toolExecutable), taskSource: counted(mise.taskSource), runTask: counted(mise.runTask) };
}

/** Plans a desired release for each tool whose recorded one no longer serves it. */
export const planUnmet = Effect.fn("host.planUnmet")(function* (office: Office, packages: ReadonlyArray<GatheredPackage>) {
  const mise = yield* Effect.cached(officeMise(office));
  const unmet = yield* unmetTools(office, packages, Effect.flatMap(mise, found => miseRegistry(found.path)));

  if (unmet.length === 0) {
    return { lines: [], failures: [] } satisfies ToolSelection;
  }
  const firewalled = yield* firewalledMise(office, yield* mise).pipe(Effect.catchTag("FirewallMissing", Effect.succeed));

  if (Predicate.isTagged(firewalled, "FirewallMissing")) {
    const { reason } = firewalled;
    const recorded = unmet.filter(tool => tool.recorded !== undefined);

    if (recorded.length > 0) {
      return { lines: [], failures: recorded.map(tool => `${lockFile} records tool ${tool.name} ${tool.recorded}, which no longer serves its packages, and no other is selected: ${reason}, then office sync`) } satisfies ToolSelection;
    }

    return { lines: [`not selecting releases of tool ${unmet.map(tool => tool.name).join(", ")} yet: ${reason}`], failures: [] } satisfies ToolSelection;
  }

  const selection: ToolSelection = yield* planTools(office, packages, { ...firewalled.inputs, unmet: true });

  selection.lines.unshift(attestation(firewalled));

  return selection;
});

/** Up's checks before any service starts: what applying would refuse from this machine's files alone (checkTools). */
export const precheckTools = Effect.fn("host.precheckTools")(function* (office: Office, gathered: Pick<Gathered, "packages">, { upgrade }: { upgrade: boolean }) {
  return yield* checkTools(office, gathered.packages, { upgrade });
});

/** Up's part: records what is still missing, then installs, and with `upgrade` switches, the shared tools. */
export const reconcileTools = Effect.fn("host.reconcileTools")(function* (office: Office, gathered: Pick<Gathered, "packages">, { upgrade }: { upgrade: boolean }) {
  const tools = yield* firewalledMise(office).pipe(Effect.catchTag("FirewallMissing", Effect.succeed));

  if (Predicate.isTagged(tools, "FirewallMissing")) {
    const idle = (yield* unmetTools(office, gathered.packages)).length === 0 && !(yield* stagingNeeded(office, gathered.packages, { upgrade }));

    return (idle ? { lines: [], failures: [] } : { lines: [], failures: [`${tools.reason}; no shared tool was selected, installed or switched`] }) satisfies Application;
  }

  let ran = false;
  const counted = counting(yield* Mise, () => { ran = true; });

  const outcome = yield* Effect.gen(function* () {
    const recorded = yield* selectTools(office, gathered.packages, { ...tools.inputs, unmet: true });
    const applied: Application = recorded.failures.length === 0 ? yield* applyTools(office, gathered.packages, { ...tools.inputs, upgrade }) : { lines: [], failures: [] };

    return { lines: [...recorded.lines, ...applied.lines], failures: [...recorded.failures, ...applied.failures] } satisfies Application;
  }).pipe(Effect.provideService(Mise, counted));

  return { ...outcome, lines: ran ? [attestation(tools), ...outcome.lines] : outcome.lines } satisfies Application;
});
