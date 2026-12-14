import { Effect, Schema } from "effect";
import { opencode } from "@office/core/opencode/handles";
import { Package } from "@office/core/sdk";
import { tools } from "@office/core/tools/handles";

// The sites whose mcp.<site> host serves Datadog's MCP server; ddog-gov.com doesn't.
const Site = Schema.String.check(Schema.isPattern(/^(?:(?:us|ap)\d+\.)?datadoghq\.com$|^datadoghq\.eu$/));

const Toolset = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9_-]*$/));

export function serverUrl(site: string, toolsets?: ReadonlyArray<string>): string {
  const url = `https://mcp.${site}/v1/mcp`;

  return toolsets === undefined ? url : `${url}?toolsets=${toolsets.join(",")}`;
}

export default Package.define({
  settings: Schema.Struct({
    site: Site.annotate({ description: "The organization's Datadog site, such as datadoghq.com (US1), us5.datadoghq.com or datadoghq.eu" }).pipe(Schema.withDecodingDefaultKey(Effect.succeed("datadoghq.com"))),
    toolsets: Schema.optionalKey(Schema.NonEmptyArray(Toolset).check(Schema.isUnique()).annotate({ description: "Datadog MCP toolsets to serve, such as core, apm or all; unset serves Datadog's default set" })),
    opencode_mcp: Schema.Boolean.annotate({ description: "Register Datadog's remote MCP server with OpenCode using OAuth" }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(true))),
    pup: Schema.Boolean.annotate({ description: "Install Datadog's pup CLI" }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(true))),
  }),
  setup: ctx => Effect.gen(function* () {
    if (ctx.settings.opencode_mcp) {
      yield* opencode.config.add(ctx, { key: "mcp.servers.datadog", value: { type: "remote", url: serverUrl(ctx.settings.site, ctx.settings.toolsets) } });
    }
    if (ctx.settings.pup) {
      yield* tools.require(ctx, { name: "github:DataDog/pup", minimum: "3.2.1", bin: "pup" });
    }
  }),
});
