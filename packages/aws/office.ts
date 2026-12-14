import { Effect, Schema } from "effect";
import { opencode } from "@office/core/opencode/handles";
import { Package } from "@office/core/sdk";
import { references } from "@office/core/references/handles";
import { tools } from "@office/core/tools/handles";
import { flociSource } from "./source.ts";

const off = Effect.succeed(false);

const settings = Schema.Struct({
  sam: Schema.Boolean.annotate({ description: "Install the AWS SAM CLI (sam)" }).pipe(Schema.withDecodingDefaultKey(off)),
  cdk: Schema.Boolean.annotate({ description: "Install the AWS CDK CLI (cdk), an npm package that runs on the machine's Node.js" }).pipe(Schema.withDecodingDefaultKey(off)),
  emulator: Schema.Boolean.annotate({ description: "Run Floci, a local AWS emulator, and its web console as package services, and give sessions the floci skill and Floci's source under references/" }).pipe(Schema.withDecodingDefaultKey(off)),
  port: Schema.Int.annotate({ description: "With the emulator: the loopback port the AWS endpoint is published on, and Floci listens on inside its container, so http://localhost.floci.io:<port> answers on the host and the compose network alike" }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(4566))),
  ui_port: Schema.Int.annotate({ description: "With the emulator: the loopback port Floci's web console is published on, which the browser opens as http://floci.localhost:<ui_port>" }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(4500))),
  storage: Schema.Literals(["memory", "persistent", "hybrid", "wal"]).annotate({ description: "With the emulator: Floci's storage mode, memory, persistent, hybrid or wal; anything but memory keeps state across restarts in the floci-data volume" }).pipe(Schema.withDecodingDefaultKey(Effect.succeed("memory"))),
  source_reference: Schema.Boolean.annotate({ description: "With the emulator: include the Floci source checkout in references/" }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(true))),
});

export default Package.define({
  // The emulator's services, variables and spawned resources are Floci's.
  namespace: "floci",
  servicesSetting: "emulator",
  spawns: { label: "floci_namespace=office-${OFFICE_NAME}-floci" },
  settings,
  setup: ctx => Effect.gen(function* () {
    yield* tools.require(ctx, { name: "aws-cli", minimum: "2.40.4", bin: "aws" });

    if (ctx.settings.sam) {
      yield* tools.require(ctx, { name: "aws-sam-cli", minimum: "1.175.0", bin: "sam" });
    }
    if (ctx.settings.cdk) {
      yield* tools.require(ctx, { name: "npm:aws-cdk", minimum: "2.1150.0", bin: "cdk" });
    }
    if (!ctx.settings.emulator) {
      return;
    }

    yield* opencode.plugins.add(ctx, { directory: "plugin" });

    if (ctx.settings.source_reference) {
      yield* references.add(ctx, {
        name: "floci", url: flociSource, ref: "main",
        description: "Floci's source and docs for the local AWS emulator (docs in docs/).",
      });
    }
  }),
});
