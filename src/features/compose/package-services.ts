import { join } from "node:path";
import { Effect, FileSystem } from "effect";

import { packageComposeFile, plannedServices, prepareServices, servicesOff, serviceStatus as composeStatus, sharedNamespaces as composeNamespaces } from "./services.ts";
import type { ComposeSource } from "./services.ts";
import { ensureGenerated, generatedFile } from "../../../packages/secrets/generated.ts";
import type { Secret } from "../../../packages/secrets/generated.ts";
import { isEnvironment, isGenerated, isService, secrets } from "../../../packages/secrets/handles.ts";
import type { Provided } from "../../../packages/secrets/handles.ts";
import { readServiceValues, removeServiceFiles, writeServiceFiles } from "../../../packages/secrets/service.ts";
import type { ServiceValue } from "../../../packages/secrets/service.ts";
import { ownerFile } from "../../../packages/secrets/store.ts";
import { secretsTools } from "../tools/host-tools.ts";
import type { Gathered } from "../../gather.ts";
import type { InstalledPackage } from "../../loader/definitions/inventory.ts";
import { machineData, OfficeError } from "../../office.ts";
import type { Office } from "../../office.ts";
import { say } from "../../report/index.ts";
import { fromPackage } from "../../office-error.ts";

/** The file of package `name`'s generated values, which the secrets package keeps on this machine. */
export function generatedPath(office: Office, name: string): string {
  return generatedFile(machineData(office, "secrets"), name);
}

function source(item: InstalledPackage): ComposeSource {
  return { name: item.entry.name, namespace: item.manifest.namespace, dir: item.dir, settings: item.settings, spawnLabel: item.manifest.spawns?.label, servicesSetting: item.manifest.servicesSetting };
}

export function sharedNamespaces(installed: Array<InstalledPackage>) {
  return composeNamespaces(installed.map(source));
}

export const serviceStatus = Effect.fn("packageServices.serviceStatus")(function* (office: Office, item: InstalledPackage) {
  return yield* composeStatus(office, source(item));
});

/**
 * The service secrets of each package with a compose file, decrypted, so a missing or locked one
 * stops `office up` before any service changes. An environment secret is read from the server's file.
 */
const serviceValues = Effect.fn("packageServices.serviceValues")(function* (office: Office, installed: ReadonlyArray<InstalledPackage>, declared: ReadonlyMap<string, ReadonlyArray<Provided>>) {
  const fs = yield* FileSystem.FileSystem;
  const values = new Map<string, ReadonlyArray<ServiceValue>>();
  const wanted = installed.flatMap(item => declared.has(item.entry.name) ? [item] : []);
  const composed: Array<InstalledPackage> = [];

  for (const item of wanted) {
    if (!servicesOff(source(item)) && (yield* fs.exists(join(item.dir, packageComposeFile)).pipe(Effect.orElseSucceed(() => false)))) {
      composed.push(item);
    }
  }

  if (composed.length === 0) {
    return values;
  }
  const tools = yield* secretsTools(office);

  for (const item of composed) {
    const owner = item.entry.name;
    const list = declared.get(owner) ?? [];
    const environment = list.filter(isEnvironment).map(secret => secret.name);
    const own = list.filter(secret => !isEnvironment(secret)).map(secret => secret.name);
    const server = office.secrets?.server;

    if (environment.length > 0 && server === undefined) {
      return yield* new OfficeError({ message: `package ${owner}'s service secret ${environment.join(", ")} is declared env: true, but office.ts names no secrets.server file to read it from` });
    }

    values.set(owner, [
      ...own.length > 0 ? yield* fromPackage(readServiceValues(office.dir, owner, ownerFile(owner), own, tools)) : [],
      ...environment.length > 0 && server !== undefined ? yield* fromPackage(readServiceValues(office.dir, owner, server, environment, tools)) : [],
    ]);
  }

  return values;
});

export const setupServiceFiles = Effect.fn("packageServices.setupServiceFiles")(function* (office: Office, gathered: Gathered) {
  return (yield* plannedServices(office, gathered.packages.map(source), gathered.selected, false)).files;
});

export const planPackageServices = Effect.fn("packageServices.planPackageServices")(function* (office: Office, upgrade: boolean, gathered: Gathered) {
  return yield* prepareServices(office, gathered.packages.map(source), gathered.selected, upgrade);
});

/** Use the same selection for service definitions, generated secrets and service secrets. */
export const preparePackageServices = Effect.fn("packageServices.preparePackageServices")(function* (office: Office, upgrade: boolean, gathered: Gathered, planned?: Effect.Success<ReturnType<typeof planPackageServices>>) {
  const { packages: installed, entries } = gathered;
  const plan = planned ?? (yield* planPackageServices(office, upgrade, gathered));
  const envFile = (name: string) => generatedPath(office, name);
  const declared = new Map<string, Record<string, Secret>>();
  const service = new Map<string, Array<Provided>>();

  for (const { owner, value } of entries(secrets)) {
    if (isService(value)) {
      service.set(owner, [...service.get(owner) ?? [], value]);
    }

    if (!isGenerated(value)) {
      continue;
    }
    const { name, ...secret } = value;

    declared.set(owner, { ...declared.get(owner), [name]: secret });
  }

  const decrypted = yield* serviceValues(office, installed, service);
  const machine = machineData(office, "secrets");

  const apply = Effect.gen(function* () {
    const { dropped, includes } = yield* plan.applyDefinitions(envFile);
    const delivered = new Set<string>();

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
        const files = yield* fromPackage(writeServiceFiles(machine, name, decrypted.get(name) ?? []));

        if (Object.keys(files).length > 0) {
          delivered.add(name);
        }

        yield* include(files);
      }
    }

    yield* fromPackage(removeServiceFiles(machine, delivered));

    return dropped;
  });

  return { upgraded: plan.upgraded, files: plan.files, apply };
});
