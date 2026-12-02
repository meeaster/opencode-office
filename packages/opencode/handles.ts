import { Schema } from "effect";
import { Registry } from "@office/sdk";
import { assetPath } from "./paths.ts";

const Asset = Schema.String.check(Schema.isPattern(assetPath));

const ServerPlugin = Schema.Struct({ directory: Asset });

/** A server plugin: a directory of the package OpenCode loads as a plugin. */
export type ServerPlugin = typeof ServerPlugin.Type;

const DesktopPanel = Schema.Struct({ file: Asset.check(Schema.isPattern(/\.cjs$/)) });

/** A desktop panel: a `.cjs` bundle of the package the desktop app loads. */
export type DesktopPanel = typeof DesktopPanel.Type;

const ConfigEntry = Schema.Struct({
  key: Schema.String.check(Schema.isPattern(/^[^.\s]+(?:\.[^.\s]+)*$/)),
  value: Schema.Unknown,
});

/** An OpenCode config value at `key`, a dotted config path such as `worktree.directory`, which the managed server receives. */
export type ConfigEntry = typeof ConfigEntry.Type;

/** The plugin and panel registries, one of each per package, and the config entries, each key once in the office. */
export const opencode = {
  plugins: Registry.define({ id: "opencode.plugins", schema: ServerPlugin, key: () => "server directory", keyScope: "package" }),
  panels: Registry.define({ id: "opencode.panels", schema: DesktopPanel, key: () => "desktop panel", keyScope: "package" }),
  config: Registry.define({ id: "opencode.config", schema: ConfigEntry, key: entry => entry.key, keyScope: "office" }),
};
