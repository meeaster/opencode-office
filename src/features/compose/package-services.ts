// CLI adapter: both definition readers already resolve to InstalledPackage. Compose receives
// native package inputs and applied state; the secrets package generates and keeps the values
// packages declare, which Compose reads from its files.
import { Effect } from "effect";

import { prepareServices, serviceStatus as composeStatus, sharedNamespaces as composeNamespaces } from "./services.ts";
import type { ComposeSource } from "./services.ts";
import { ensureGenerated, generatedFile } from "../../../packages/secrets/generated.ts";
import type { Secret } from "../../../packages/secrets/generated.ts";
import { isGenerated, secrets } from "../../../packages/secrets/handles.ts";
import { gatherPackages } from "../../gather.ts";
import type { Gathered } from "../../gather.ts";
import type { InstalledPackage } from "../../loader/definitions/inventory.ts";
import { machineData } from "../../office.ts";
import type { Office } from "../../office.ts";
import { say } from "../../report/index.ts";
import { fromPackage } from "../../office-error.ts";

/** The file of package `name`'s generated values, which the secrets package keeps on this machine. */
export function generatedPath(office: Office, name: string): string {
  return generatedFile(machineData(office, "secrets"), name);
}

function source(item: InstalledPackage): ComposeSource {
  return { name: item.entry.name, namespace: item.manifest.namespace, dir: item.dir, settings: item.settings, spawnLabel: item.manifest.spawns?.label };
}

export function sharedNamespaces(installed: Array<InstalledPackage>) {
  return composeNamespaces(installed.map(source));
}

export const serviceStatus = Effect.fn("packageServices.serviceStatus")(function* (office: Office, item: InstalledPackage) {
  return yield* composeStatus(office, source(item));
});

/**
 * `gathered` is the caller's gathering, made here when it has none. `apply` writes the definitions,
 * the generated values the secrets registry declares and the includes. Only a complete gathering's
 * registry can be read, and `office up` starts nothing without one; an incomplete one generates nothing.
 */
export const preparePackageServices = Effect.fn("packageServices.preparePackageServices")(function* (office: Office, upgrade: boolean, gathered?: Pick<Gathered, "inventory" | "entries" | "complete">) {
  const packages = gathered ?? (yield* gatherPackages(office));
  const { installed, selected } = packages.inventory;
  const plan = yield* prepareServices(office, installed.map(source), selected, upgrade);
  const envFile = (name: string) => generatedPath(office, name);
  const declared = new Map<string, Record<string, Secret>>();

  for (const { owner, value } of packages.complete ? packages.entries(secrets) : []) {
    if (!isGenerated(value)) {
      continue;
    }
    const { name, ...secret } = value;

    declared.set(owner, { ...declared.get(owner), [name]: secret });
  }

  const apply = Effect.gen(function* () {
    const { dropped, includes } = yield* plan.applyDefinitions(envFile);

    for (const item of installed) {
      const name = item.entry.name;
      const include = includes.get(name);

      // Active Compose includes need an env file even with no declarations. Packages with
      // declarations need their values even without a Compose service (e.g. a host unit).
      const values = declared.get(name) ?? {};

      if (include === undefined && Object.keys(values).length === 0) {
        continue;
      }
      const path = envFile(name);

      for (const key of yield* fromPackage(ensureGenerated(path, values))) {
        yield* say(`generated ${key} for package ${name} in ${path}`, "office: ");
      }

      if (include) {
        yield* include;
      }
    }

    return dropped;
  });

  return { upgraded: plan.upgraded, apply };
});
