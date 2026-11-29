import { Effect, Schema } from "effect";
import { opencode } from "@office/opencode";
import { Package } from "@office/sdk";
import { mise } from "@office/mise-integration";
import { tools } from "@office/tools";
import { agentBrowser } from "./tool.ts";

const chrome = "/usr/bin/google-chrome-stable";

export default Package.define({
  settings: Schema.Struct({
    agent_browser_tools: Schema.String.annotate({ description: "The tool profiles the agent-browser MCP server starts with (`agent-browser mcp --tools`), comma-separated, such as core, core,network or all; empty for no agent-browser server" }).pipe(Schema.withDecodingDefaultKey(Effect.succeed("core"))),
    browse: Schema.Boolean.annotate({ description: "Whether the office gets Browse, the user's own Chrome, installed and as the browse MCP server" }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(true))),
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
});
