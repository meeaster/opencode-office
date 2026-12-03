// Which objects the SDK made. Not exported to packages: only the office executable asks, through
// its own copy of this module.
import { Predicate } from "effect";
import type { Access, Definition, SettingsSchema } from "./index.ts";

const definitions = new WeakSet<object>();

/** Records `definition` as made by `Package.define` and returns it. */
export function markDefinition<Definition extends object>(definition: Definition): Definition {
  definitions.add(definition);

  return definition;
}

/** Whether `value` is a definition this module's `Package.define` returned. */
export function markedDefinition(value: unknown): value is Definition<SettingsSchema> {
  return Predicate.isObjectKeyword(value) && definitions.has(value);
}

const integrations = new WeakSet<object>();

/** Records `integration` as made by `Package.integration` and returns it. */
export function markIntegration<Integration extends object>(integration: Integration): Integration {
  integrations.add(integration);

  return integration;
}

/** Whether `value` is an integration this module's `Package.integration` returned. */
export function markedIntegration(value: unknown): value is object {
  return Predicate.isObjectKeyword(value) && integrations.has(value);
}

const accesses = new WeakSet<object>();

/** Records `access` as made by `Package.access` and returns it. */
export function markAccess<Access extends object>(access: Access): Access {
  accesses.add(access);

  return access;
}

/** Whether `value` is a function this module's `Package.access` returned. */
export function markedAccess(value: unknown): value is Access {
  return Predicate.isFunction(value) && accesses.has(value);
}
