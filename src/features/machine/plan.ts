import { Config, Effect } from "effect";

import { plain } from "../../lib/plain.ts";
import { globalConfD, miseRemovalReason, prepareConfD, wantedMiseFiles } from "../mise-integration/machine-files.ts";
import { isCurrentServerUnit, removeServerFile, serverRemovalReason } from "../opencode/server-units.ts";
import { firewallRemovalReason, firstFirewallInstallNotice, missingSfw, removeEmptyFirewallFolders, sfwLine, wantedFirewall } from "../tools/firewall.ts";
import { wantedEnvironment } from "./host-env.ts";
import type { MachineLine, PlanContext, Reconciliation, WantedFiles } from "./owned-files.ts";
import { envFilePath } from "./paths.ts";
import { consentCommand } from "./record.ts";

export const machinePlan = Effect.fn("machine.machinePlan")(function* (context: PlanContext) {
  const environment = yield* wantedEnvironment(context);
  const links = yield* wantedMiseFiles(context);
  const firewall = yield* plain(() => wantedFirewall(context.office));

  return {
    wanted: [...links, environment.entry, ...firewall.wanted],
    problems: [...environment.problems, ...firewall.problems],
  } satisfies WantedFiles;
});

export const machineReconciliation = {
  plan: machinePlan,
  currentManagedFile: isCurrentServerUnit,
  removeManagedFile: removeServerFile,
  removalReason(office, file) {
    return serverRemovalReason(file) ?? miseRemovalReason(file) ?? firewallRemovalReason(office, file) ?? "as machine.toml is gone";
  },
  removeEmptyFolders: removeEmptyFirewallFolders,
  prepareFolders: prepareConfD,
  syncWithoutConsent: (office) => Effect.gen(function* () {
    const firewall = office.socketFirewall ? ", and package downloads don't go through Socket Firewall" : "";

    return `not linking machine.toml and .office/mise/ into ${yield* globalConfD()} or writing ${yield* plain(() => envFilePath())} yet, so the office's tools apply nowhere${firewall}: office writes outside its folder only once you agree; run ${consentCommand}`;
  }),
  afterPlacement: firstFirewallInstallNotice,
  initialReport: () => Effect.gen(function* () {
    if (!(yield* Config.String("MISE_GLOBAL_CONFIG_FILE").pipe(Config.withDefault(""), Effect.orDie))) return [];

    return [{ ok: "warn", name: "machine", detail: "MISE_GLOBAL_CONFIG_FILE is set here, which makes mise ignore its global conf.d and so the office's linked tools; unset it" } satisfies MachineLine];
  }),
  reportWithoutConsent: () => Effect.gen(function* () {
    return { ok: false, name: "machine", detail: `no consent for this office to manage this machine, so machine.toml and the packages' setup in .office/mise/ apply nowhere and ${yield* plain(() => envFilePath())} isn't written; run ${consentCommand}, then office sync` } satisfies MachineLine;
  }),
  reportDeferredFile: sfwLine,
  missingDeferredFile: missingSfw,
} satisfies Reconciliation;
