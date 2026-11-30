import type { EntrySchema, RegistryDefinition } from "../../sdk/index.ts";
import { parseEntries, problemText } from "../../src/gather.ts";
import { registeredRegistry } from "../../src/loader/definitions/registration.ts";

type Handle = RegistryDefinition<EntrySchema>;

export function registryProviders(...handles: Handle[]) {
  return new Map(handles.map(handle => [handle.id, registeredRegistry(handle)]));
}

export function registryProblem(handle: Handle, value: unknown) {
  const { problems } = parseEntries({ dir: "/office", references: [] }, [{
    name: "demo", namespace: "demo", settings: {}, folder: "/office/packages/demo", root: "/office/packages/demo",
    registered: { additions: [{ id: handle.id, value }], registries: registryProviders(handle) },
  }]);

  return problems.map(problemText).join("; ");
}
