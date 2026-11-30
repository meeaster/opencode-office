import { Effect, Schema } from "effect";
import { opencode } from "@office/opencode";
import { Package } from "@office/sdk";
import { secrets } from "@office/secrets";

export default Package.define({
  settings: Schema.Struct({
    opencode_mcp: Schema.Boolean.annotate({ description: "Whether OpenCode registers the github MCP server, GitHub's remote MCP server, which connects sessions with the token the owner stores with office secrets set github GITHUB_TOKEN" }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(true))),
    executor_app: Schema.Boolean.annotate({ description: "Whether sessions reach GitHub through the github Executor app, with the accounts people connect in Executor. Needs the executor package, whose office up and office apps deploy deploy the app" }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
    readonly: Schema.Boolean.annotate({ description: "Whether the github MCP server offers only GitHub's read tools (X-MCP-Readonly). A read-only fine-grained token enforces it as well" }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
  }),
  setup: ctx => Effect.gen(function* () {
    if (ctx.settings.executor_app) yield* ctx.providers.require("executor", "executor_app");
    yield* opencode.plugins.add(ctx, { directory: "plugin" });
    if (ctx.settings.opencode_mcp) {
      yield* secrets.add(ctx, {
        name: "GITHUB_TOKEN",
        label: "GitHub token",
        guide: "Create a fine-grained token at https://github.com/settings/personal-access-tokens for the repositories sessions may use, with read-only permissions if the office should only read. It starts with github_pat_.",
        pattern: "^(github_pat_|ghp_|gho_|ghu_|ghs_)|^[a-f0-9]{40}$",
      });
    }
  }),
});
