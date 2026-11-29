import type { RegistryDefinition, RegistryEntry } from "../../sdk/index.ts";
import { parseEntries, problemText } from "../../src/gather.ts";
import { compileSchema } from "../../src/loader/definitions/settings.ts";

export function registryProviders(...handles: RegistryDefinition<RegistryEntry>[]) {
  return new Map(handles.map(handle => [handle.id, { handle, validate: compileSchema(handle.schema) }]));
}

export function registryProblem(handle: RegistryDefinition<RegistryEntry>, value: RegistryEntry) {
  const { problems } = parseEntries({ dir: "/office", references: [] }, [{
    name: "demo", namespace: "demo", settings: {}, folder: "/office/packages/demo", root: "/office/packages/demo",
    registered: { additions: [{ id: handle.id, value }], registries: registryProviders(handle) },
  }]);

  return problems.map(problemText).join("; ");
}
