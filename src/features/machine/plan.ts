import { Effect } from "effect";

import { miseGlobalConfigFile } from "../../lib/env.ts";

import { globalConfD, miseRemovalReason, prepareConfD, wantedMiseFiles } from "../mise-integration/machine-files.ts";
import { isCurrentServerUnit, removeServerFile, serverRemovalReason } from "../opencode/server-units.ts";
import { firewallRemovalReason, firstFirewallInstallNotice, missingSfw, removeEmptyFirewallFolders, sfwLine, wantedFirewall } from "../tools/firewall.ts";
import { UserSystemd } from "../systemd/user-systemd.ts";
import { wantedEnvironment } from "./host-env.ts";
import type { MachineLine, PlanContext, Reconciliation, WantedFiles } from "./owned-files.ts";
import { machineFolders } from "./paths.ts";
import { consentCommand } from "./record.ts";
import { Mise } from "../tools/mise/mise.ts";

export const machinePlan = Effect.fn("machine.machinePlan")(function* (context: PlanContext) {
  const environment = yield* wantedEnvironment(context);
  const links = yield* wantedMiseFiles(context);
  const firewall = yield* wantedFirewall(context.office);

  return {
    wanted: [...links, environment.entry, ...firewall.wanted],
    problems: [...environment.problems, ...firewall.problems],
  } satisfies WantedFiles;
});

/** The machine's reconciliation hooks, on the caller's user manager and mise (the registry for machine.toml's holds, the mise the firewall's wrapper runs): the record runs them with files and processes only. */
export const machineReconciliation = Effect.map(Effect.all([UserSystemd, Mise]), ([systemd, mise]) => ({
  plan: (context: PlanContext) => machinePlan(context).pipe(Effect.provideService(Mise, mise)),
  currentManagedFile: isCurrentServerUnit,
  removeManagedFile: (file, missing) => removeServerFile(file, missing).pipe(Effect.provideService(UserSystemd, systemd)),
  removalReason: (office, file) => Effect.gen(function* () {
    return serverRemovalReason(file) ?? miseRemovalReason(file) ?? (yield* firewallRemovalReason(office, file)) ?? "as machine.toml is gone";
  }),
  removeEmptyFolders: removeEmptyFirewallFolders,
  prepareFolders: prepareConfD,
  syncWithoutConsent: (office) => Effect.gen(function* () {
    const firewall = office.socketFirewall ? ", and package downloads don't go through Socket Firewall" : "";

    return `not linking machine.toml and .office/mise/ into ${yield* globalConfD()} or writing ${(yield* machineFolders).envFile} yet, so the office's tools apply nowhere${firewall}: office writes outside its folder only once you agree; run ${consentCommand}`;
  }),
  afterPlacement: firstFirewallInstallNotice,
  initialReport: () => Effect.gen(function* () {
    if (!(yield* miseGlobalConfigFile)) {
      return [];
    }

    return [{ ok: "warn", name: "machine", detail: "MISE_GLOBAL_CONFIG_FILE is set here, which makes mise ignore its global conf.d and so the office's linked tools; unset it" } satisfies MachineLine];
  }),
  reportWithoutConsent: () => Effect.gen(function* () {
    return { ok: false, name: "machine", detail: `no consent for this office to manage this machine, so machine.toml and the packages' setup in .office/mise/ apply nowhere and ${(yield* machineFolders).envFile} isn't written; run ${consentCommand}, then office sync` } satisfies MachineLine;
  }),
  reportDeferredFile: sfwLine,
  missingDeferredFile: missingSfw,
} satisfies Reconciliation));
