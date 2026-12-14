import { Effect, Schema, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { join } from "node:path";
import { opencode } from "@office/core/opencode/handles";
import { Package, PackageError } from "@office/core/sdk";
import { mise } from "@office/core/mise-integration/handles";
import { tools } from "@office/core/tools/handles";
import { agentBrowser } from "./tool.ts";

const chrome = "/usr/bin/google-chrome-stable";

/** deadbolt.py's exit status when the bridge never answered: Windows→WSL interop hung, not a configuration fault. */
const interopTimeout = 3;

/** deadbolt.py exited with interopTimeout: a check reports it as a warning; up still fails with it. */
class DeadboltInteropTimeout extends Schema.TaggedError<DeadboltInteropTimeout>()("DeadboltInteropTimeout", { message: Schema.String }) {}

const text = <E>(stream: Stream.Stream<Uint8Array, E>) => Stream.mkString(Stream.decodeText(stream));

/** Runs the Deadbolt script: what it printed, or a failure with what it said went wrong. */
const deadbolt = Effect.fn("browser.deadbolt")(function* (dir: string, action: "install" | "check") {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const script = join(dir, ".office/packages/browser/scripts/deadbolt.py");

  return yield* Effect.scoped(Effect.gen(function* () {
    const child = yield* spawner.spawn(ChildProcess.make("/usr/bin/python3", [script, action], { detached: false, stdin: "ignore", stdout: "pipe", stderr: "pipe" }));
    const [stdout, stderr, status] = yield* Effect.all([text(child.stdout), text(child.stderr), child.exitCode], { concurrency: "unbounded" });

    if (status === interopTimeout) {
      return yield* new DeadboltInteropTimeout({ message: stderr.trim() });
    }

    if (status !== 0) {
      return yield* new PackageError({ message: stderr.trim() || `deadbolt.py ${action} exited ${status}` });
    }

    return stdout.trim();
  })).pipe(Effect.catchTag("PlatformError", error => Effect.fail(new PackageError({ message: error.message }))));
});

export default Package.define({
  settings: Schema.Struct({
    agent_browser_tools: Schema.String.annotate({ description: "The tool profiles the agent-browser MCP server starts with (`agent-browser mcp --tools`), comma-separated, such as core, core,network or all; empty for no agent-browser server" }).pipe(Schema.withDecodingDefaultKey(Effect.succeed("core"))),
    browse: Schema.Boolean.annotate({ description: "Whether the office gets Browse, the user's own Chrome, installed and as the browse MCP server" }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(true))),
    deadbolt: Schema.Boolean.annotate({ description: "Set up the Deadbolt CLI in WSL and its native extension for Windows Chrome" }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
    system_chrome: Schema.Boolean.annotate({ description: "Whether an office on Ubuntu 24.04 or 26.04 amd64 under WSL has agent-browser launch Google Chrome Stable from Google's apt repository, /usr/bin/google-chrome-stable (the Chrome WSLg runs, with a temporary profile of its own each launch), which `office setup` offers to install once (mise asks for sudo) and unattended-upgrades keeps patched. Independent of browse" }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
  }),
  setup: ctx => Effect.gen(function* () {
    yield* opencode.plugins.add(ctx, { directory: "plugin" });
    yield* tools.require(ctx, agentBrowser);

    if (ctx.settings.browse) {
      yield* tools.require(ctx, { name: "bun", minimum: "1.4.4", bin: "bun" });
      yield* mise.installs.add(ctx, { name: "install", destination: "~/.local/bin/browse", ready: "~/.local/bin/browse", executable: true, script: "scripts/install-browse.ts", description: "Browse" });
    }

    yield* mise.recipes.add(ctx, {
      name: "chrome",
      setting: "system_chrome",
      description: "Google Chrome Stable from Google's apt repository, for agent-browser",
      platforms: ["ubuntu-24.04-amd64-wsl", "ubuntu-26.04-amd64-wsl"],
      prepare: "scripts/google-chrome-apt-source.sh",
      verify: "scripts/verify-system-chrome.sh",
      bootstrap: "system/google-chrome.toml",
      ready: [
        chrome,
        "/etc/apt/sources.list.d/google-chrome.sources",
        "/usr/bin/certutil",
        "/usr/share/fonts/truetype/noto/NotoColorEmoji.ttf",
        "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
        "/usr/bin/unattended-upgrade",
      ],
      env: { AGENT_BROWSER_EXECUTABLE_PATH: chrome },
    });
  }),
  up: ({ office, settings }) => settings.deadbolt
    ? deadbolt(office.dir, "install").pipe(Effect.map(line => [line]), Effect.catchTag("DeadboltInteropTimeout", error => Effect.fail(new PackageError({ message: error.message }))))
    : Effect.void,
  check: ({ office, settings }) => settings.deadbolt
    ? deadbolt(office.dir, "check").pipe(
      Effect.as([]),
      Effect.catchTags({
        DeadboltInteropTimeout: error => Effect.succeed([{ level: "warning" as const, message: error.message }]),
        PackageError: error => Effect.succeed([{ level: "failed" as const, message: error.message }]),
      }),
    )
    : Effect.succeed([]),
});
