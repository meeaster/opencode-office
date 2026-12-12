import { Effect, Schema } from "effect";
import { opencode } from "@office/core/opencode/handles";
import { Package } from "@office/core/sdk";
import { secrets } from "@office/core/secrets/handles";

export default Package.define({
  namespace: "doop",
  settings: Schema.Struct({
    port: Schema.Int.annotate({ description: "The loopback port Doop is published on, and listens on inside its container, so the browser opens http://localhost:<port>" }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(41_441))),
    url: Schema.String.annotate({ description: "The exact address the browser opens Doop at, when a reverse proxy such as a Tailscale Service fronts it, such as https://doop.<tailnet>.ts.net, without a trailing slash; empty for http://localhost:<port>" }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(""))),
    executor_app: Schema.Boolean.annotate({ description: "Whether sessions reach Doop through the doop Executor app, with one Doop account a person connects in Executor for the whole office. Needs the executor package, whose office up and office apps deploy deploy the app" }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
    opencode_mcp: Schema.optionalKey(Schema.Boolean.annotate({ description: "Whether OpenCode registers the doop MCP server, which connects sessions with the Doop agent key the owner stores with office secrets set design DOOP_AGENT_KEY. Defaults to the opposite of executor_app" })),
    oauth: Schema.Boolean.annotate({ description: "Whether the doop Executor app offers signing in to Doop (OAuth) beside the agent key. Without url, Doop then opens at http://doop.localhost:<port>, which the browser and Executor's container both reach; with url, that address must reach Doop from Executor's container too. False offers only the agent key and keeps http://localhost:<port>" }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(true))),
  }),
  secrets: {
    DOOP_BETTER_AUTH_SECRET: { generate: "hex", bytes: 32 },
    DOOP_SECRETS_ENCRYPTION_KEYS: { generate: "base64", bytes: 32, prefix: "k1:" },
    DOOP_DB_PASSWORD: { generate: "hex", bytes: 32 },
  },
  setup: ctx => Effect.gen(function* () {
    if (ctx.settings.executor_app) {
      yield* ctx.providers.require("executor", "executor_app");
    }
    yield* opencode.plugins.add(ctx, { directory: "plugin" });
    if (ctx.settings.opencode_mcp ?? !ctx.settings.executor_app) {
      yield* secrets.add(ctx, {
        name: "DOOP_AGENT_KEY",
        label: "Doop agent key",
        guide: "In Doop, Settings → Agent keys: create one named after the office. It starts with dpk_.",
        pattern: "^dpk_",
      });
    }
  }),
});
