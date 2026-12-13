// Tells every session where the office's Git worktrees go and how to name them.
import { Effect } from "effect";
import { Plugin } from "@opencode/plugin/effect";
import type { SessionDomain } from "@opencode/plugin/effect/session";

export const text = [
  "# Worktrees",
  "",
  "Create Git worktrees at `worktrees/<repo>-<branch>`.",
  "After merging, move the session back to the main checkout. Remove your clean, unlocked, unused worktree there with `git worktree remove <path>`. Confirm the merge before removing leftovers flagged by `office check`.",
].join("\n");

/** The host domains and methods this plugin calls: OpenCode passes the whole `Plugin.Context`, a test only these. */
export interface Host {
  readonly session: Pick<SessionDomain, "hook"> & { readonly instructions: { readonly entry: Pick<SessionDomain["instructions"]["entry"], "put"> } };
}

export default Plugin.define({
  id: "worktrees",
  effect: (ctx: Host) => Effect.gen(function* () {
    const attached = new Set<string>();

    yield* ctx.session.hook("prompt", ({ sessionID }) => attached.has(sessionID)
      ? Effect.void
      : ctx.session.instructions.entry.put({ sessionID, key: "worktrees", value: text }).pipe(
        Effect.andThen(Effect.sync(() => attached.add(sessionID))),
        Effect.catch(error => Effect.logError(`worktrees plugin: cannot add the Worktrees section: ${String(error)}`)),
      ));
  }),
});
