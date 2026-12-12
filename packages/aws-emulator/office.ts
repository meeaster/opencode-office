import { Effect, Schema } from "effect";
import { opencode } from "@office/core/opencode/handles";
import { Package } from "@office/core/sdk";
import { references } from "@office/core/references/handles";
import { tools } from "@office/core/tools/handles";
import { flociSource } from "./source.ts";

const settings = Schema.Struct({
  port: Schema.Int.annotate({ description: "The loopback port the AWS endpoint is published on, and Floci listens on inside its container, so http://localhost.floci.io:<port> answers on the host and the compose network alike" }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(4566))),
  ui_port: Schema.Int.annotate({ description: "The loopback port Floci's web console is published on, which the browser opens as http://floci.localhost:<ui_port>" }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(4500))),
  storage: Schema.Literals(["memory", "persistent", "hybrid", "wal"]).annotate({ description: "Floci's storage mode, memory, persistent, hybrid or wal; anything but memory keeps state across restarts in the floci-data volume" }).pipe(Schema.withDecodingDefaultKey(Effect.succeed("memory"))),
  source_reference: Schema.Boolean.annotate({ description: "Include the Floci source checkout in references/" }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(true))),
});

export default Package.define({
  namespace: "floci",
  spawns: { label: "floci_namespace=office-${OFFICE_NAME}-floci" },
  settings,
  setup: ctx => Effect.gen(function* () {
    yield* opencode.plugins.add(ctx, { directory: "plugin" });
    yield* tools.require(ctx, { name: "aws-cli", minimum: "2.40.4", bin: "aws" });

    if (!ctx.settings.source_reference) {
      return;
    }

    yield* references.add(ctx, {
      name: "floci", url: flociSource, ref: "main",
      description: "Floci's source and docs for the local AWS emulator (docs in docs/).",
    });
  }),
});
