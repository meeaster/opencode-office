import { Effect, Schema } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { opencode } from "@office/core/opencode/handles";
import { Package } from "@office/core/sdk";
import { secrets } from "@office/core/secrets/handles";
import { tools } from "@office/core/tools/handles";
import { Jira } from "./jira.ts";

/** Whether a Docker daemon answers `docker info`; act runs workflows in it, and the office doesn't manage it. */
const dockerAnswers = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  return yield* Effect.scoped(spawner.spawn(ChildProcess.make("docker", ["info"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" })).pipe(Effect.flatMap(child => child.exitCode)));
}).pipe(Effect.map(status => status === 0), Effect.catch(() => Effect.succeed(false)));

export default Package.define({
  settings: Schema.Struct({
    jira: Schema.optionalKey(Jira.annotate({ description: "Desktop Jira links: map a base owner/repository or organization/* to an HTTPS site origin. Exact repository wins. Off by default." })),
    opencode_mcp: Schema.Boolean.annotate({ description: "Whether OpenCode registers the github MCP server, GitHub's remote MCP server, which connects sessions with the token the owner stores with office secrets set github GITHUB_TOKEN" }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(true))),
    executor_app: Schema.Boolean.annotate({ description: "Whether sessions reach GitHub through the github Executor app, with the accounts people connect in Executor. Needs the executor package, whose office up and office apps deploy deploy the app" }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
    readonly: Schema.Boolean.annotate({ description: "Whether the github MCP server offers only GitHub's read tools (X-MCP-Readonly). A read-only fine-grained token enforces it as well" }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
    act: Schema.Boolean.annotate({ description: "Whether the office installs act, which runs GitHub Actions workflows locally in Docker; on by default, false for an office without Docker. Needs a Docker daemon the office doesn't manage; office check warns when docker info fails" }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(true))),
  }),
  setup: ctx => Effect.gen(function* () {
    if (ctx.settings.executor_app) {
      yield* ctx.providers.require("executor", "executor_app");
    }
    yield* opencode.plugins.add(ctx, { directory: "plugin" });
    yield* tools.require(ctx, { name: "actionlint", minimum: "1.7.12", bin: "actionlint" });
    // actionlint checks run: scripts with it.
    yield* tools.require(ctx, { name: "shellcheck", minimum: "0.11.0", bin: "shellcheck" });
    yield* tools.require(ctx, { name: "zizmor", minimum: "1.33.1", bin: "zizmor" });
    if (ctx.settings.act) {
      yield* tools.require(ctx, { name: "act", minimum: "0.2.99", bin: "act" });
    }
    if (ctx.settings.opencode_mcp) {
      yield* secrets.add(ctx, {
        name: "GITHUB_TOKEN",
        label: "GitHub token",
        guide: "Create a fine-grained token at https://github.com/settings/personal-access-tokens for the repositories sessions may use, with read-only permissions if the office should only read. It starts with github_pat_.",
        pattern: "^(github_pat_|ghp_|gho_|ghu_|ghs_)|^[a-f0-9]{40}$",
      });
    }
  }),
  check: ({ settings }) => settings.act
    ? Effect.map(dockerAnswers, answers => answers ? [] : [{ level: "warning" as const, message: "act needs a Docker daemon, and docker info fails here; start Docker, or turn off the github package's act setting" }])
    : Effect.succeed([]),
});
