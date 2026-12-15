import type { PackageSource } from "../../sdk/index.ts";

export function workspaceSource(dir: string): PackageSource {
  return { kind: "workspace", collection: "@test/local", dir };
}
