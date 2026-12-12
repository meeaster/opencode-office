import { Effect, Schema } from "effect";
import { mise } from "@office/core/mise-integration/handles";
import { opencode } from "@office/core/opencode/handles";
import { Package } from "@office/core/sdk";
import { tools } from "@office/core/tools/handles";
import releases from "./releases.json";

export default Package.define({
  settings: Schema.Struct({
    version: Schema.String.annotate({ description: "Windows x64 agent-desktop release to activate." }).pipe(Schema.withDecodingDefaultKey(Effect.succeed("1.3.1"))),
  }),
  setup: ctx => Effect.gen(function* () {
    yield* tools.provide(ctx, {
      name: "agent-desktop-windows",
      versionSetting: "version",
      install: mise.task("stage"),
      releases: () => releases,
      bin: "agent-desktop.exe",
    });
    yield* opencode.plugins.add(ctx, { directory: "plugin" });
  }),
});
