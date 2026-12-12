import { Effect, Schema } from "effect";
import type { ChildProcessSpawner } from "effect/process";
import { opencode } from "@office/core/opencode/handles";
import { Package } from "@office/core/sdk";
import { systemd } from "@office/core/systemd/handles";
import { routes } from "./route.ts";
import { bridgeUnit, officeKey } from "./service.ts";

const flag = (description: string) => Schema.Boolean.annotate({ description }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(false)));

export default Package.define({
  setup: ctx => Effect.gen(function* () {
    // An explicit Executor route without its provider is an error, never a silent switch to OpenCode.
    if (ctx.settings.executor_app) {
      yield* ctx.providers.require("executor", "executor_app");
    }
    yield* opencode.plugins.add(ctx, { directory: "plugin" });
    // The readiness probe runs at office up, outside setup, with the services setup runs with.
    const services = yield* Effect.context<ChildProcessSpawner.ChildProcessSpawner>();

    // Settings are read per request, so a selection change restarts nothing.
    yield* systemd.userUnits.add(ctx, bridgeUnit(ctx.settings.bridge_port, routes(ctx.settings), (facts, name) => Effect.provide(officeKey(facts, name), services)));
  }),
  secrets: {
    CHATGPT_APPS_BRIDGE_KEY: { generate: "hex", bytes: 32 },
    CHATGPT_APPS_OPENCODE_KEY: { generate: "hex", bytes: 32 },
  },
  settings: Schema.Struct({
    executor_app: flag("Reach the selected connectors through the ChatGPT Executor app. Needs the executor package."),
    opencode_mcp: Schema.optionalKey(Schema.Boolean.annotate({ description: "Register connector servers directly in OpenCode. Defaults to the opposite of executor_app." })),
    bridge_port: Schema.Int.annotate({ description: "Host loopback port for the shared authenticated MCP service." })
      .check(Schema.isBetween({ minimum: 1024, maximum: 65_535 }))
      .pipe(Schema.withDecodingDefaultKey(Effect.succeed(41_442))),
    connectors: Schema.Array(Schema.NonEmptyString)
      .annotate({ description: "Apps to enable for the selected clients, by display name, slug, or connector ID. An empty list selects none." })
      .check(Schema.isUnique())
      .pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
    show_unselected_connectors: flag("Allow other linked ChatGPT connectors as initially disabled servers in OpenCode's MCP picker."),
  }),
});
