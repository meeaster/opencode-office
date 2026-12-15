import { workspaceSource } from "./package-source.ts";
import type { EntrySchema, RegistryDefinition } from "../../sdk/index.ts";
import { parseEntries, problemText } from "../../src/gather.ts";

type Handle = RegistryDefinition<EntrySchema>;

export function registryProviders(...handles: Array<Handle>) {
  return new Map(handles.map(handle => [handle.id, handle]));
}

export function registryProblem(handle: Handle, value: unknown) {
  const { problems } = parseEntries([{
    name: "demo", namespace: "demo", settings: {}, source: workspaceSource("/office/packages/demo"), folder: "/office/packages/demo", root: "/office/packages/demo",
    registered: { additions: [{ id: handle.id, value }], registries: registryProviders(handle) },
  }]);

  return problems.map(problemText).join("; ");
}
