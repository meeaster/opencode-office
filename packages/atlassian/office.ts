import { Effect, Schema } from "effect";
import { mise } from "@office/core/mise-integration/handles";
import { opencode } from "@office/core/opencode/handles";
import { Package } from "@office/core/sdk";
import { tools } from "@office/core/tools/handles";
import list from "./releases.json";

const serverUrl = "https://mcp.atlassian.com/v2/mcp";

export function releases(on = `${process.platform}-${process.arch}`) {
  return list.flatMap(({ version, published, sha256 }) => {
    const digest = Object.entries(sha256).find(([name]) => name === on)?.[1];

    return digest === undefined ? [] : [{ version, published, digests: { twg: `sha256:${digest}` } }];
  });
}

export default Package.define({
  settings: Schema.Struct({
    jira: Schema.optionalKey(Schema.Struct({
      site: Schema.String.check(Schema.isPattern(/^https:\/\/[a-z0-9][a-z0-9-]*\.atlassian\.net$/)),
      boards: Schema.NonEmptyArray(Schema.Int.check(Schema.isGreaterThan(0), Schema.isInt32())).check(
        Schema.makeFilter(ids => new Set(ids).size === ids.length || "duplicate Jira board ID"),
      ),
    }).annotate({ description: "Jira Cloud site origin and Scrum board IDs in Desktop display order" })),
    opencode_mcp: Schema.Boolean.annotate({ description: "Register Atlassian's remote MCP server with OpenCode using OAuth" }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(true))),
    twg: Schema.Boolean.annotate({ description: "Install Atlassian's Teamwork Graph CLI (twg)" }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(true))),
    enable_skills: Schema.Boolean.annotate({ description: "Offer the bundled TWG, Jira and Confluence skills in OpenCode when twg is enabled" }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(true))),
    twg_version: Schema.String.annotate({ description: "The twg release to install, one the package's releases.json lists" }).pipe(Schema.withDecodingDefaultKey(Effect.succeed("1.5.0"))),
  }),
  setup: ctx => Effect.gen(function* () {
    if (ctx.settings.opencode_mcp) {
      yield* opencode.config.add(ctx, { key: "mcp.servers.atlassian", value: { type: "remote", url: serverUrl } });
    }
    if (ctx.settings.twg) {
      yield* tools.provide(ctx, { name: "twg", versionSetting: "twg_version", install: mise.task("stage-twg"), releases, bin: "twg" });
      if (ctx.settings.enable_skills) {
        yield* tools.require(ctx, { name: "twg", minimum: "1.5.0", bin: "twg", postinstall: "collect-skills.sh" });
        yield* opencode.plugins.add(ctx, { directory: "plugin" });
      }
    }
  }),
});
