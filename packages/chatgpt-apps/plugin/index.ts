import { Effect, Redacted, Schema } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { Plugin, Tool } from "@opencode/plugin/effect";
import type { MCPDomain } from "@opencode/plugin/effect/mcp";
import type { ToolDomain } from "@opencode/plugin/effect/tool";
import { officeRootOf, packageFolderOf } from "@office/core/sdk/applied-settings";
import { credential } from "./credential.ts";
import { startDiscovery } from "./discovery.ts";
import { readSelection } from "./settings.ts";
import type { Selection } from "./settings.ts";

class CatalogError extends Schema.TaggedError<CatalogError>()("CatalogError", { message: Schema.String }) {}

const Connector = Schema.Struct({ id: Schema.String, name: Schema.String, slug: Schema.String });

/** The connectors the host bridge lists, with the address and headers OpenCode reaches them with. */
const catalog = Effect.fn("chatgptApps.catalog")(function* (directory: string, selection: Selection) {
  const base = `http://127.0.0.1:${selection.port}`;
  const headers = { Authorization: `Bearer ${Redacted.value(yield* credential(directory, "CHATGPT_APPS_OPENCODE_KEY"))}` };
  const client = yield* HttpClient.HttpClient;

  const connectors = yield* Effect.gen(function* () {
    const response = yield* client.execute(HttpClientRequest.get(`${base}/connectors`, { headers }));

    if (response.status < 200 || response.status >= 300) {
      return yield* new CatalogError({ message: `ChatGPT connector listing returned HTTP ${response.status}; check the host service with office check.` });
    }

    return yield* HttpClientResponse.schemaBodyJson(Schema.Array(Connector))(response);
  }).pipe(
    Effect.timeout("90 seconds"),
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
    Effect.catchTags({ HttpClientError: error => new CatalogError({ message: error.message }), SchemaError: error => new CatalogError({ message: error.message }), TimeoutError: error => new CatalogError({ message: error.message }) }),
  );

  return { connectors, headers, base };
}, Effect.provide(FetchHttpClient.layer));

export type Host = {
  readonly mcp: Pick<MCPDomain, "transform" | "reload">;
  readonly tool: Pick<ToolDomain, "transform">;
};

export default Plugin.define({
  id: "chatgpt-apps",
  effect: (ctx: Host) => Effect.gen(function* () {
    const directory = yield* Effect.orDie(packageFolderOf(import.meta.dirname, "chatgpt-apps"));
    const office = yield* Effect.orDie(officeRootOf(directory));

    yield* startDiscovery(ctx.mcp, office, selection => catalog(directory, selection));

    yield* ctx.tool.transform(editor => {
      editor.namespace({ name: "chatgpt-apps", description: "Discover ChatGPT connectors available to the host's Codex login." });
      editor.add({
        name: "list_connectors",
        options: { namespace: "chatgpt-apps", codemode: true },
        description: "List available ChatGPT connector IDs, display names and slugs, including unselected connectors. `selected` indicates a match in the applied `office.chatgpt-apps.connectors` list.",
        input: Schema.Struct({}),
        output: Schema.Struct({ connectors: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String, slug: Schema.String, selected: Schema.Boolean })) }),
        execute: () => Effect.gen(function* () {
          const { connectors } = yield* catalog(directory, yield* readSelection(office));
          const settings = yield* readSelection(office);

          return { output: { connectors: connectors.map(connector => ({ ...connector, selected: settings.includes(connector) })) } };
        }).pipe(Effect.mapError(error => new Tool.Error({ message: error.message }))),
      });
    });
  }),
});
