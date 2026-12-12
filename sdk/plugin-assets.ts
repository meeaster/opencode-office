import { join } from "node:path";

// Declared by the bundle itself, never by the host or a shared global.
declare const __officePluginBinding: { readonly id: string; readonly digest: string };

export const pluginBinding = typeof __officePluginBinding === "object" ? __officePluginBinding : undefined;

export function pluginAssets(id: string, digest: string) {
  return join(".office/runtime/plugins", id, digest);
}

export const boundAssets = pluginBinding && pluginAssets(pluginBinding.id, pluginBinding.digest);
