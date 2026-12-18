import type { AgentDomain } from "@opencode/plugin/effect/agent";
import type { MCPDomain } from "@opencode/plugin/effect/mcp";
import type { SessionDomain } from "@opencode/plugin/effect/session";
import { Effect } from "effect";

export interface ExploreHost {
  readonly agent: Pick<AgentDomain, "transform" | "reload">;
  readonly mcp: Pick<MCPDomain, "list">;
  readonly session: Pick<SessionDomain, "hook">;
}

export const explore = Effect.fn("opencode.explore")(function* (ctx: ExploreHost) {
  let actions: Array<string> = [];

  yield* ctx.agent.transform(editor => {
    if (!editor.get("explore")) {
      return;
    }

    editor.update("explore", agent => {
      agent.description = [agent.description, "Also use for read-only research across external services via MCP."].filter(Boolean).join(" ");
      agent.system = [agent.system, "You may search external services via MCP. Use only read-only operations. Never change local or remote state, send messages, or trigger actions through any tool. If unsure whether a call is read-only, skip it and report the limitation."].filter(Boolean).join("\n\n");

      // OpenCode uses the last matching rule. Insert after Explore's built-in deny, before owner rules.
      const base = agent.permissions.findIndex(rule => rule.action === "*" && rule.resource === "*" && rule.effect === "deny");
      if (base < 0) {
        return;
      }

      agent.permissions.splice(base + 1, 0, ...["search", ...actions].map(action => ({ action, resource: "*", effect: "allow" as const })));
    });
  });

  // Other plugins may register servers after this plugin loads. Refresh before each prompt, including child prompts.
  yield* ctx.session.hook("prompt", () => Effect.gen(function* () {
    const servers = yield* ctx.mcp.list();
    const next = servers.data.map(({ name }) => name.replaceAll(/[^a-zA-Z0-9_-]/g, "_") + "_*").sort();
    if (next.length === actions.length && next.every((action, i) => action === actions[i])) {
      return;
    }

    actions = next;
    yield* ctx.agent.reload();
  }).pipe(Effect.catch(error => Effect.logError("Cannot refresh Explore MCP permissions", error))));
});
