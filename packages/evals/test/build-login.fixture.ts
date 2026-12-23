// Runs apart from the test because sign-in locations are read when modules load.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { buildLaunch, judgeLaunch } from "../src/adapters/builds.ts";
import { invoke } from "../src/adapters/opencode.ts";
import { leaks } from "../src/adapters/redaction.ts";
import { parseJudge, parseVariant } from "../src/core/parse.ts";

const [root] = process.argv.slice(2);
const variant = (model: string) =>
  parseVariant({
    id: "one",
    model,
    environment: {
      kind: "minimal",
      skills: [],
      instructions: [],
      mcps: [],
      projectConfig: "disable",
    },
  });
/** What a launch leaves in the home that is about to enter the container, or why it refused. */
async function staged(
  model: string,
  file: string,
  shortLivedMs = 60_000,
  launch = buildLaunch(root, variant(model)),
  builder?: string,
) {
  let found = "";
  try {
    const none = undefined;
    const remote = {
      cwd: "/work/repo",
      shortLivedMs,
      enter(home: string): Promise<never> {
        const secrets = [model, builder].map((m) => (m === go ? 3 : m === claude ? 2 : 1));
        if (builder && secrets.some((n) => !leaks("fixture-access-" + n))) {
          throw Error("Missing leak protection for one of the roles");
        }
        found = readFileSync(join(home, file), "utf8");
        return Promise.reject(Error("captured"));
      },
      leave: () => Promise.resolve(),
    };
    await invoke(
      root,
      root,
      { ...variant(model), builder },
      "x",
      5,
      none,
      none,
      none,
      none,
      launch,
      remote,
    );
  } catch (error) {
    return found || (error instanceof Error ? error.message : String(error));
  }
  return found;
}
const go = "opencode-go/deepseek-v4.1-flash#high";
const claude = "claude-agent/sonnet#medium",
  openai = "openai/gpt-x#medium";
const auth = "data/opencode/auth.json",
  config = "config/opencode/opencode.json";
const judge = judgeLaunch(root, parseJudge({ id: "one", model: openai }));
process.stdout.write(
  JSON.stringify({
    openaiGo: await staged(
      openai,
      auth,
      60_000,
      buildLaunch(root, { ...variant(openai), builder: go }),
      go,
    ),
    claudeGo: await staged(
      claude,
      auth,
      60_000,
      buildLaunch(root, { ...variant(claude), builder: go }),
      go,
    ),
    pair: await staged(
      openai,
      ".claude/.credentials.json",
      60_000,
      buildLaunch(root, { ...variant(openai), builder: claude }),
      claude,
    ),
    reverse: await staged(
      claude,
      auth,
      60_000,
      buildLaunch(root, { ...variant(claude), builder: openai }),
      openai,
    ),
    claude: await staged(claude, ".claude/.credentials.json"),
    openai: await staged(openai, auth),
    expired: await staged(openai, auth, 7_200_000),
    buildConfig: await staged(openai, config),
    judgeConfig: await staged(openai, config, 60_000, judge),
  }),
);
