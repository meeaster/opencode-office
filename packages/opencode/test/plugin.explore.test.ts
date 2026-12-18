import { expect, test } from "bun:test";
import { Agent, Location } from "@opencode/plugin/effect";
import type { AgentEditor } from "@opencode/plugin/effect/agent";
import type { Types } from "effect";
import { Effect, Schema } from "effect";
import { hookHandler, promptEvent } from "../../../test/support/plugin-office.fixture.ts";
import { explore } from "../plugin/explore.ts";

test("Explore follows registered servers while explicit rules take priority", async () => {
  const location = Schema.decodeUnknownSync(Location.PublicRef)({ directory: "/office" });
  const registered = { dispose: Effect.void };
  let servers = ["issue-tracker"];
  let prompt: Effect.Effect<void> = Effect.die("missing prompt hook");
  let transform: ((editor: AgentEditor) => void) | undefined;
  const load = () => {
    const agent: Types.DeepMutable<Agent.Info> = Agent.Info.default(Agent.ID.make("explore"));
    agent.permissions.push(
      { action: "*", resource: "*", effect: "deny" },
      { action: "issue-tracker_write", resource: "*", effect: "deny" },
      { action: "logs_eu_export", resource: "*", effect: "ask" },
    );
    transform?.({
      get: id => id === agent.id ? agent : undefined,
      update: (id, change) => { expect(id).toBe(agent.id); change(agent); },
      default: () => {}, remove: () => {}, list: () => [agent],
    });
    return agent.permissions;
  };
  let rules = load();
  const decision = (action: string) => rules.findLast(rule => new Bun.Glob(rule.action).match(action))?.effect;

  await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    yield* explore({
      agent: {
        transform: callback => Effect.sync(() => { transform = callback; return registered; }),
        reload: () => Effect.sync(() => { rules = load(); }),
      },
      mcp: { list: () => Effect.succeed({ location, data: servers.map(name => ({ name, status: { status: "connected" as const } })) }) },
      session: { hook: (name, callback) => Effect.sync(() => {
        const run = hookHandler(name, callback);
        prompt = run({ prompt: promptEvent("ses_research") });
        return registered;
      }) },
    });
    rules = load();
    expect(decision("search")).toBe("allow");
    yield* prompt;
    expect(decision("issue-tracker_read")).toBe("allow");
    expect(decision("issue-tracker_write")).toBe("deny");
    expect(decision("other_tool")).toBe("deny");
    servers = ["logs.eu"];
    yield* prompt;
    expect(decision("issue-tracker_read")).toBe("deny");
    expect(decision("search")).toBe("allow");
    expect(decision("logs_eu_search")).toBe("allow");
    expect(decision("logs_eu_export")).toBe("ask");
  })));
});
