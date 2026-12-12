import { join } from "node:path";

export type PackageKind = "built-in" | "remote" | "local";

export const pulledFolder = ".office/packages";

export function packageDeliveryDir(dir: string, item: { entry: { name: string } }) {
  return join(dir, pulledFolder, item.entry.name);
}
