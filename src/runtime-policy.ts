import { isDeepStrictEqual } from "node:util";
import { Effect, Schema } from "effect";
import { sha256 } from "./lib/hash.ts";
import { LockEntry } from "./lock-schema.ts";
import type { ToolLock } from "./lock-schema.ts";
import { selectsPackage } from "./office.ts";
import type { Office } from "./office.ts";
import { OfficeError } from "./office-error.ts";
import { ageHours, Name, pinnedTools, Text } from "./schema.ts";
import type { PinnedTool, SettingValue } from "./schema.ts";
import { defaultPins, lockFile, readLock, readLockSection } from "./versions.ts";
import type { Pin } from "./versions.ts";

type RuntimeOffice = Pick<Office, "tools">;

export function runtimePolicy(office: RuntimeOffice, tool: PinnedTool) {
  const { version, minimumReleaseAge } = office.tools.runtimes[tool];
  const enabled = tool === "sfw" ? { enabled: office.tools.socketFirewall } : {};

  return version === undefined
    ? { track: "release" as const, hours: ageHours(minimumReleaseAge), ...enabled }
    : { pin: version, ...enabled };
}

export function runtimeBinding(office: RuntimeOffice, tool: PinnedTool) {
  return `sha256:${sha256(JSON.stringify([tool, runtimePolicy(office, tool)]))}`;
}

export function validArtifact(tool: PinnedTool, pin: Pin) {
  if (!Schema.is(LockEntry)(pin) || (tool === "sfw" && pin.platforms?.["linux-x64"] !== pin.digest)) {
    return false;
  }
  const tested = defaultPins[tool];

  return pin.version !== tested.version || (pin.digest === tested.digest && isDeepStrictEqual(pin.platforms, tested.platforms));
}

export function matchesPolicy(office: RuntimeOffice, tool: PinnedTool, pin: Pin) {
  const exact = office.tools.runtimes[tool].version;

  return pin.policy === runtimeBinding(office, tool) && (exact === undefined || pin.version === exact) && validArtifact(tool, pin);
}

export const requireRuntimePins = Effect.fn("runtimePolicy.requireRuntimePins")(function* (office: Pick<Office, "dir" | "tools">) {
  const pins = yield* readLock(office.dir);
  const stale = pinnedTools.filter(tool => !pins || !matchesPolicy(office, tool, pins[tool]));

  if (!pins || stale.length) {
    return yield* new OfficeError({ message: `${lockFile} has no matching resolution for ${stale.join(", ")}; run office pin` });
  }

  return pins;
});

/** Keep the lock snapshot separate from the owner's tracks, including on repeated reads. */
export const runtimeOffice = Effect.fn("runtimePolicy.runtimeOffice")(function* (office: Office) {
  return selectsPackage(office, "tools")
    ? { ...office, runtimePins: yield* requireRuntimePins(office) }
    : office;
});

const bins = Schema.Array(Text).check(Schema.isMinLength(1));
export const ToolInputs = Schema.Array(Schema.Struct({
  entry: Schema.Struct({ name: Name }),
  settings: Schema.Record(Schema.String, Text),
  claims: Schema.Struct({
    required: Schema.Array(Schema.Struct({ name: Text, minimum: Text, bin: bins })),
    provided: Schema.Array(Schema.Struct({ name: Text, versionSetting: Text, bin: bins })),
  }),
}));
export type ToolInputs = typeof ToolInputs.Type;
export type ToolPackage = Omit<ToolInputs[number], "settings"> & { readonly settings: Readonly<Record<string, SettingValue>> };

function byName(a: { name: string }, b: { name: string }) {
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

/** Only values consumed by admission, never a provider's release callback or unrelated settings. */
export function toolInputs(packages: ReadonlyArray<ToolPackage>): ToolInputs {
  return packages.flatMap(({ entry, settings, claims }) => {
    if (!claims.required.length && !claims.provided.length) {
      return [];
    }
    const required = claims.required.map(({ name, minimum, bin }) => ({ name, minimum, bin: bin.toSorted() })).sort(byName);
    const provided = claims.provided.map(({ name, versionSetting, bin }) => ({ name, versionSetting, bin: bin.toSorted() })).sort(byName);
    const values = Object.fromEntries(provided.flatMap(({ versionSetting }) => {
      const version = settings[versionSetting];

      return typeof version === "string" ? [[versionSetting, version] as const] : [];
    }));

    return [{ entry: { name: entry.name }, settings: values, claims: { required, provided } }];
  }).sort((a, b) => byName(a.entry, b.entry));
}

export function sharedBinding(office: Pick<Office, "tools" | "packages">, packages: ReadonlyArray<ToolPackage>) {
  const ages = new Map(office.packages.map(entry => [entry.name, entry.minimumReleaseAge]));
  const inputs = toolInputs(packages).map(item => ({
    ...item, hours: ageHours(ages.get(item.entry.name) ?? office.tools.minimumReleaseAge),
  }));

  return `sha256:${sha256(JSON.stringify(inputs))}`;
}

export function bindTools(tools: ToolLock, policy: string): ToolLock {
  return new Map([...tools].map(([name, { version }]) => [name, { version, policy }]));
}

export function matchesSharedPolicy(tools: ToolLock, policy: string) {
  return [...tools.values()].every(row => row.policy === policy);
}

/** Cold bootstrap may have no rows yet. Existing rows belong to the published demands. */
export const requireSharedPolicy = Effect.fn("runtimePolicy.requireSharedPolicy")(function* (office: Office, applied: { office: Office; toolInputs: ToolInputs }, packages: ReadonlyArray<ToolPackage>) {
  const policy = sharedBinding(applied.office, applied.toolInputs);
  const tools = yield* readLockSection(office.dir, "tools");

  if (policy !== sharedBinding(office, packages) || !matchesSharedPolicy(tools, policy)) {
    return yield* new OfficeError({ message: `${lockFile} or package tool demands differ from the applied policy; run office sync` });
  }
});
