// CLI adapter: both definition readers already resolve to InstalledPackage. Compose receives
// native package inputs and applied state; secret declarations and their values stay here.
import { join } from "node:path";
import { Effect, FileSystem } from "effect";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Base64 from "effect/encoding/Base64";
import * as Hex from "effect/encoding/Hex";

import * as compose from "./services.ts";
import { type InstalledPackage, installedPackages, type InstalledPackages } from "../../loader/definitions/inventory.ts";
import { plain } from "../../lib/plain.ts";
import { type Office, OfficeError, readEnvFile } from "../../office.ts";
import { say } from "../../report/index.ts";
import type { PackageManifest } from "../../loader/sources/manifest-schema.ts";

export function secretsPath(office: Office, name: string): string {
  return join(office.state, "packages", `${name}.env`);
}

export const packageSecret = Effect.fn("packageServices.packageSecret")(function* (office: Office, name: string, key: string) {
  const item = (yield* installedPackages(office)).installed.find(({ entry }) => entry.name === name);

  if (!item || !Object.hasOwn(item.manifest.secrets, key)) return yield* new OfficeError({ message: `no installed package ${name} declares ${key}` });
  const values = yield* plain(() => readEnvFile(secretsPath(office, name)));

  if (!Object.hasOwn(values, key)) return yield* new OfficeError({ message: `${name}: ${key} has not been generated; run office up` });

  return values[key];
});

/** A new value for one of a package's secrets. */
const generateSecret = Effect.fnUntraced(function* (secret: PackageManifest["secrets"][string]) {
  const bytes = yield* (yield* SecureRandom.SecureRandom).randomBytes(secret.bytes);

  return `${secret.prefix ?? ""}${secret.generate === "hex" ? Hex.encode(bytes) : Base64.encode(bytes)}`;
});

// The env file is rewritten as it was read, a leading BOM included.
const utf8 = new TextDecoder("utf-8", { ignoreBOM: true });

/**
 * Adds each of `secrets` missing from the env file at `path` (mode 600) and succeeds with the names
 * it added. An existing value is never replaced: services sign users in and encrypt with them.
 */
export const ensureSecrets = Effect.fn("packageServices.ensureSecrets")(function* (path: string, secrets: PackageManifest["secrets"]) {
  const fs = yield* FileSystem.FileSystem;
  const existing = yield* plain(() => readEnvFile(path));
  const missing = Object.keys(secrets).filter((key) => existing[key] === undefined);
  const before = (yield* fs.exists(path)) ? utf8.decode(yield* fs.readFile(path)) : "";
  const lines = yield* Effect.forEach(missing, (key) => generateSecret(secrets[key]).pipe(Effect.map((value) => `${key}=${value}\n`)));

  yield* fs.writeFileString(path, `${before}${before === "" || before.endsWith("\n") ? "" : "\n"}${lines.join("")}`, { mode: 0o600 });
  yield* fs.chmod(path, 0o600);

  return missing;
}, Effect.provide(SecureRandom.layerWebCrypto), Effect.catchTag("PlatformError", (error) => Effect.fail(new OfficeError({ message: error.message }))));

function source(item: InstalledPackage): compose.ComposeSource {
  return { name: item.entry.name, namespace: item.manifest.namespace, dir: item.dir, settings: item.settings, spawnLabel: item.manifest.spawns?.label };
}

export function sharedNamespaces(installed: InstalledPackage[]) {
  return compose.sharedNamespaces(installed.map(source));
}

export const serviceStatus = Effect.fn("packageServices.serviceStatus")(function* (office: Office, item: InstalledPackage) {
  return yield* compose.serviceStatus(office, source(item));
});

/** `inventory` is the caller's packages, read here when it has none. `apply` writes the definitions, the env files and the includes. */
export const preparePackageServices = Effect.fn("packageServices.preparePackageServices")(function* (office: Office, upgrade: boolean, inventory?: InstalledPackages) {
  const { installed, selected } = inventory ?? (yield* installedPackages(office));
  const plan = yield* compose.prepareServices(office, installed.map(source), selected, upgrade);
  const envFile = (name: string) => secretsPath(office, name);

  const apply = Effect.gen(function* () {
    const { dropped, includes } = yield* plan.applyDefinitions(envFile);

    for (const item of installed) {
      const name = item.entry.name;
      const include = includes.get(name);

      // Active Compose includes need an env file even with no declarations. Packages with
      // declarations need their values even without a Compose service (e.g. a host unit).
      if (include === undefined && Object.keys(item.manifest.secrets).length === 0) continue;
      const path = envFile(name);

      for (const key of yield* ensureSecrets(path, item.manifest.secrets)) yield* say(`generated ${key} for package ${name} in ${path}`, "office: ");

      if (include) yield* include;
    }

    return dropped;
  });

  return { upgraded: plan.upgraded, apply };
});
