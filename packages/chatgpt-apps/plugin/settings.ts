import { Effect, Schema } from "effect";
import { readAppliedSettingsAs, readAppliedSettingsAtAs } from "@office/core/sdk/applied-settings";
import { routes } from "../route.ts";

/** The package's settings the plugin and bridge read, as office sync publishes them. */
export const Settings = Schema.Struct({
  connectors: Schema.optionalKey(Schema.Array(Schema.String)),
  show_unselected_connectors: Schema.optionalKey(Schema.Boolean),
  executor_app: Schema.optionalKey(Schema.Boolean),
  opencode_mcp: Schema.optionalKey(Schema.Boolean),
  bridge_port: Schema.optionalKey(Schema.Number),
});

export type Settings = typeof Settings.Type;

export type Connector = { readonly id: string; readonly name: string; readonly slug: string };

/** Which routes are on, the bridge's port, and which connectors the settings select. */
export type Selection = {
  readonly executor: boolean;
  readonly direct: boolean;
  readonly port: number;
  readonly showUnselected: boolean;
  readonly includes: (connector: Connector) => boolean;
};

export function selectionOf(settings: Settings): Selection {
  const selected = new Set(settings.connectors?.map(value => value.toLowerCase()));
  const { executor, direct } = routes(settings);

  return {
    executor,
    direct,
    port: settings.bridge_port ?? 41_442,
    showUnselected: settings.show_unselected_connectors === true,
    includes: connector => selected.has(connector.id.toLowerCase()) || selected.has(connector.name.toLowerCase()) || selected.has(connector.slug),
  };
}

/** The package's selection as the office last applied it, read afresh on each run. */
export const readSelection = Effect.fn("chatgptApps.readSelection")(function* (officeRoot: string) {
  return selectionOf(yield* readAppliedSettingsAs(officeRoot, "chatgpt-apps", Settings));
});

/** The package's selection from the applied settings snapshot file at `settingsPath`, read afresh on each run. */
export const readSelectionAt = Effect.fn("chatgptApps.readSelectionAt")(function* (settingsPath: string) {
  return selectionOf(yield* readAppliedSettingsAtAs(settingsPath, "chatgpt-apps", Settings));
});
