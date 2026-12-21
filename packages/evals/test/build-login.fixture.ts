// Runs apart from the test because sign-in locations are read when modules load.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { buildLaunch } from "../src/adapters/builds.ts";
import { invoke } from "../src/adapters/opencode.ts";
import { pricingContext } from "../src/adapters/pricing.ts";
import { parseVariant } from "../src/core/parse.ts";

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
async function signIn(model: string, file: string, shortLivedMs = 60_000) {
  let found = "";
  try {
    const none = undefined;
    const remote = {
      cwd: "/work/repo",
      shortLivedMs,
      enter(home: string): Promise<never> {
        found = readFileSync(join(home, file), "utf8");
        return Promise.reject(Error("captured"));
      },
      leave: () => Promise.resolve(),
    };
    const v = variant(model);
    const launch = buildLaunch(root, v);
    await invoke(root, root, v, "x", 5, none, none, none, none, launch, remote);
  } catch (error) {
    return found || (error instanceof Error ? error.message : String(error));
  }
  return found;
}
const claude = "claude-agent/claude-sonnet-5-5#medium";
const providers = buildLaunch(root, variant(claude)).settings.providers;
process.stdout.write(
  JSON.stringify({
    claude: await signIn(claude, ".claude/.credentials.json"),
    openai: await signIn("openai/gpt-x#medium", "data/opencode/auth.json"),
    expired: await signIn("openai/gpt-x#medium", "data/opencode/auth.json", 7_200_000),
    alias: await signIn("claude-agent/sonnet#medium", "x"),
    efforts: providers?.["claude-agent"].models["claude-sonnet-5-5"].variants,
    price: pricingContext().pricing["claude-agent/claude-sonnet-5-5"],
  }),
);
