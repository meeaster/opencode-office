// The office's applied settings snapshot: written by a complete package application, read by
// runtimes through `@office/sdk/applied-settings` and `office settings get`, compared by check.
import { dirname } from "node:path";
import { Effect, FileSystem } from "effect";
import { type AppliedSettings, AppliedSettingsError, appliedSettingsFile, appliedSettingsPath, canonicalJson, readAppliedSnapshot } from "../sdk/applied-settings-legacy.ts";
import { type Office, OfficeError } from "./office.ts";
import { atomicWrite } from "./lib/atomic-write.ts";
import { plain } from "./lib/plain.ts";

/** A selected package's settings, as package application and check hold them. */
type PackageSettings = { entry: { name: string }; settings: AppliedSettings };

const utf8 = new TextDecoder("utf-8", { ignoreBOM: true });

/** The snapshot's path, refused when it would be reached through a link. */
const ownFile = (officeRoot: string) => Effect.try({ try: () => appliedSettingsFile(officeRoot), catch: error => error }).pipe(
  Effect.catch(error => error instanceof AppliedSettingsError ? Effect.fail(new OfficeError(error.message)) : Effect.die(error)),
);

/**
 * Makes the snapshot's folder, `.office/runtime/`, so a plugin linked by this sync can watch it
 * before any settings are published there. Refuses a redirected `.office` or folder.
 */
export const prepareAppliedSettings = Effect.fn("appliedSettings.prepare")(function* (office: Pick<Office, "dir">) {
  yield* (yield* FileSystem.FileSystem).makeDirectory(dirname(yield* ownFile(office.dir)), { recursive: true });
}, Effect.catchTag("PlatformError", error => Effect.fail(new OfficeError(error.message))));

/**
 * Makes the snapshot of the office in `officeRoot` hold `packages`, with every object's keys
 * sorted so the same packages and settings always give the same bytes, replacing it by rename
 * and only when those bytes change. Succeeds with whether it wrote.
 */
export const writeAppliedSnapshot = Effect.fn("appliedSettings.writeSnapshot")(function* (officeRoot: string, packages: Record<string, AppliedSettings>) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* ownFile(officeRoot);
  const text = `${canonicalJson({ packages }, 2)}\n`;
  const current = yield* fs.readFile(path).pipe(Effect.map(bytes => utf8.decode(bytes)), Effect.orElseSucceed(() => undefined));

  if (current === text) return false;
  yield* plain(() => atomicWrite(path, text, 0o644));

  return true;
});

/** Publishes every selected package's settings. Only a complete application calls it: `installed` must be the whole selection. */
export const publishAppliedSettings = Effect.fn("appliedSettings.publish")(function* (office: Pick<Office, "dir">, installed: readonly PackageSettings[]) {
  const wrote = yield* writeAppliedSnapshot(office.dir, Object.fromEntries(installed.map(item => [item.entry.name, item.settings] as const)));

  return wrote ? [`wrote ${appliedSettingsPath}`] : [];
});

export type AppliedState = { ok: true; packages: Map<string, AppliedSettings> } | { ok: false; problem: string };

/** The published snapshot, or why it can't be read, for check. Never writes. */
export const appliedState = Effect.fn("appliedSettings.state")(function* (office: Pick<Office, "dir">) {
  return yield* Effect.try({ try: () => readAppliedSnapshot(office.dir), catch: error => error }).pipe(Effect.match({
    onSuccess: (packages): AppliedState => ({ ok: true, packages }),
    onFailure: (error): AppliedState => ({
      ok: false,
      problem: error instanceof AppliedSettingsError ? error.message : `${appliedSettingsPath} can't be read: ${error instanceof Error ? error.message : String(error)}`,
    }),
  }));
});

/** What check says about one package's applied settings: undefined when the snapshot holds them. */
export function appliedDifference(state: AppliedState, item: PackageSettings): string | undefined {
  if (!state.ok) return state.problem;
  const applied = state.packages.get(item.entry.name);

  if (applied === undefined) return `${appliedSettingsPath} has no entry for it; office sync publishes it`;

  if (canonicalJson(applied) !== canonicalJson(item.settings)) return `${appliedSettingsPath} holds other settings for it; office sync publishes them`;
}

/** Each snapshot entry for a package office.yaml no longer selects. */
export function staleApplied(state: AppliedState, selected: ReadonlySet<string>): string[] {
  if (!state.ok) return [];

  return [...state.packages.keys()].filter(name => !selected.has(name)).sort().map(name => `${appliedSettingsPath} holds settings for package ${name}, which office.yaml no longer selects (office sync removes them)`);
}
