import { Effect } from "effect";

import { hasDeclaredUnits } from "../systemd/units.ts";
import { selectsPackage } from "../../office.ts";
import type { Office } from "../../office.ts";
import type { Gathered } from "../../gather.ts";
import { miseGlobalConfigFile } from "../../lib/env.ts";

import { globalConfD, miseRemovalReason, wantedMiseFiles } from "../mise-integration/machine-files.ts";
import { isCurrentServerUnit, removeServerFile, serverRemovalReason } from "../opencode/server-units.ts";
import { firewallRemovalReason, removeEmptyFirewallFolders, wantedFirewall } from "../tools/firewall.ts";
import { UserSystemd } from "../systemd/user-systemd.ts";
import { wantedEnvironment } from "./host-env.ts";
import type { MachineLine, PlanContext, Reconciliation, WantedFiles } from "./owned-files.ts";
import { machineFolders } from "./paths.ts";
import { claim, consentCommand } from "./record.ts";
import { Mise } from "../tools/mise/mise.ts";

export const machinePlan = Effect.fn("machine.machinePlan")(function* (context: PlanContext) {
  const { office, packages, entries } = context;
  const links = selectsPackage(office, "mise-integration") ? yield* wantedMiseFiles(context) : [];
  const firewall = yield* wantedFirewall(office);
  const wanted = [...links, ...firewall.wanted];
  const problems = [...firewall.problems];

  // A new package's claims need consent before sync has delivered its fragments.
  const packageEnvironment = packages.some(({ manifest, claims }) => manifest.host ||
    Object.values(claims).some(claim => Array.isArray(claim) ? claim.length > 0 : claim !== undefined));
  if (wanted.length || office.opencode || packageEnvironment || hasDeclaredUnits(entries)) {
    const environment = yield* wantedEnvironment(context);
    wanted.push(environment.entry);
    problems.push(...environment.problems);
  }
  return { wanted, problems } satisfies WantedFiles;
});

/** An office with no wanted files still reconciles and reports its own consent record. */
export const machineUse = Effect.fn("machine.machineUse")(function* (office: Office, gather: Gathered) {
  const current = yield* claim(office);
  const record = current.kind === "ours" ? current.record : { files: [] };
  const plan = yield* machinePlan({ ...gather, office, record });
  if (plan.wanted.length) {
    return "wanted" as const;
  }
  return current.kind === "ours" ? "claimed" as const : "none" as const;
});

/** The machine's reconciliation hooks, on the caller's user manager and mise (the registry for machine.mise.toml's holds, the mise the firewall's wrapper runs): the record runs them with files and processes only. */
export const machineReconciliation = Effect.map(Effect.all([UserSystemd, Mise]), ([systemd, mise]) => ({
  plan: (context: PlanContext) => machinePlan(context).pipe(Effect.provideService(Mise, mise)),
  currentManagedFile: isCurrentServerUnit,
  removeManagedFile: (file, missing) => removeServerFile(file, missing).pipe(Effect.provideService(UserSystemd, systemd)),
  removalReason: (office, file) => Effect.gen(function* () {
    if (file.path === (yield* machineFolders).envFile) {
      return "as this office no longer needs a host environment";
    }
    return serverRemovalReason(file) ?? (yield* miseRemovalReason(office, file)) ?? (yield* firewallRemovalReason(office, file)) ?? "as machine.mise.toml is gone";
  }),
  removeEmptyFolders: removeEmptyFirewallFolders,
  syncWithoutConsent: (office) => Effect.gen(function* () {
    const firewall = office.socketFirewall ? ", and package downloads don't go through Socket Firewall" : "";

    return `not linking machine.mise.toml and .office/mise/ into ${yield* globalConfD()} or writing ${(yield* machineFolders).envFile} yet, so the office's tools apply nowhere${firewall}: office writes outside its folder only once you agree; run ${consentCommand}`;
  }),
  initialReport: () => Effect.gen(function* () {
    if (!(yield* miseGlobalConfigFile)) {
      return [];
    }

    return [{ ok: "warn", name: "machine", detail: "MISE_GLOBAL_CONFIG_FILE is set here, which makes mise ignore its global conf.d and so the office's linked tools; unset it" } satisfies MachineLine];
  }),
  reportWithoutConsent: () => Effect.gen(function* () {
    return { ok: false, name: "machine", detail: `no consent for this office to manage this machine, so machine.mise.toml and the packages' setup in .office/mise/ apply nowhere and ${(yield* machineFolders).envFile} isn't written; run ${consentCommand}, then office sync` } satisfies MachineLine;
  }),
} satisfies Reconciliation));
