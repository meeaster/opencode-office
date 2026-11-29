// Which objects the SDK made, and with which API. Not exported to packages: only the office
// executable asks, through its own copy of this module.
import type { Access, Definition, EntrySchema, RegistryDefinition, SettingsSchema } from "./index.ts";

/** The API a definition, integration or registry was made with: the Effect one, or the legacy one (legacy.ts). */
export type Kind = "effect" | "legacy";

const defined = new WeakMap<object, Kind>();

/** Records `definition` as made by `Package.define` (`effect`) or `Package.legacy` and returns it. */
export function mark<Definition extends object>(definition: Definition, kind: Kind): Definition {
  defined.set(definition, kind);

  return definition;
}

/** Which API made `value`, when this module's `Package.define` or `Package.legacy` returned it. */
export function marked(value: unknown): Kind | undefined {
  return typeof value === "object" && value !== null ? defined.get(value) : undefined;
}

/** Whether `value` is a definition this module's `Package.define` returned. */
export function effectDefinition(value: unknown): value is Definition<SettingsSchema> {
  return marked(value) === "effect";
}

const integrations = new WeakMap<object, Kind>();

/** Records `integration` as made by `Package.integration` (`effect`) or `Package.legacyIntegration` and returns it. */
export function markIntegration<Integration extends object>(integration: Integration, kind: Kind): Integration {
  integrations.set(integration, kind);

  return integration;
}

/** Which API made `value`, when this module's `Package.integration` or `Package.legacyIntegration` returned it. */
export function markedIntegration(value: unknown): Kind | undefined {
  return value instanceof Object ? integrations.get(value) : undefined;
}

// Keyed by the handle's schema, which a provider object spreading the handle (`{ ...handle, add }`) keeps.
const registries = new WeakMap<object, Kind>();

/** Records `registry` as made by `Registry.define` (`effect`) or `Registry.legacy` and returns it. */
export function markRegistry<Registry extends { readonly schema: unknown }>(registry: Registry, kind: Kind): Registry {
  // A schema that isn't an object is refused when the handle is registered.
  if (registry.schema instanceof Object) registries.set(registry.schema, kind);

  return registry;
}

/** Whether `value` is a handle this module's `Registry.define` made, or a copy of one. */
export function effectRegistry(value: unknown): value is RegistryDefinition<EntrySchema> {
  return value instanceof Object && "schema" in value && value.schema instanceof Object && registries.get(value.schema) === "effect";
}

const accesses = new WeakSet<object>();

/** Records `access` as made by `Package.access` and returns it. */
export function markAccess<Access extends object>(access: Access): Access {
  accesses.add(access);

  return access;
}

/** Whether `value` is a function this module's `Package.access` returned. */
export function markedAccess(value: unknown): value is Access {
  return value instanceof Function && accesses.has(value);
}
