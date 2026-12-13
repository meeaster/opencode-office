// Tells every session where the office's Git worktrees go and how to name them.
import { Effect } from "effect";
import { Plugin } from "@opencode/plugin/effect";
import type { SessionDomain } from "@opencode/plugin/effect/session";

export const text = [
  "# Worktrees",
  "",
  "Git worktrees go in `worktrees/` at the office root, named `<repo>-<branch>`, such as `opencode-office-warming-package`.",
  "After merging your changes, move the session back to the main checkout. If your worktree is clean, unlocked and no longer in use, run `git worktree remove <path>` from that checkout. `office check` flags possible leftovers; confirm the work has landed before removing one.",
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
