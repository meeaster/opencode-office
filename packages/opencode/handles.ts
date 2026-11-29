import { Registry } from "@office/sdk";
import { assetPath } from "./paths.ts";

/** A server plugin: a directory of the package OpenCode loads as a plugin. */
export type ServerPlugin = { directory: string };

/** A desktop panel: a `.cjs` bundle of the package the desktop app loads. */
export type DesktopPanel = { file: string };

/** The plugin and panel registries, one of each per package. */
export const opencode = {
  plugins: Registry.legacy<ServerPlugin>({
    id: "opencode.plugins",
    schema: {
      type: "object",
      additionalProperties: false,
      required: ["directory"],
      properties: { directory: { type: "string", pattern: assetPath.source } },
    },
    key: () => "server directory",
    keyScope: "package",
  }),
  panels: Registry.legacy<DesktopPanel>({
    id: "opencode.panels",
    schema: {
      type: "object",
      additionalProperties: false,
      required: ["file"],
      properties: { file: { type: "string", pattern: assetPath.source, allOf: [{ pattern: "\\.cjs$" }] } },
    },
    key: () => "desktop panel",
    keyScope: "package",
  }),
};
