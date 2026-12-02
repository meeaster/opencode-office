// Tells every session where the office's Git worktrees go and how to name them.
import { Effect } from "effect";
import { Plugin } from "@opencode/plugin/effect";

export const text = [
  "# Worktrees",
  "",
  "Git worktrees go in `worktrees/` at the office root, named `<repo>-<branch>`, such as `opencode-office-warming-package`. OpenCode's own worktree create puts them there. `scratch/` is for throwaway work. `office check` warns about a worktree whose branch is merged and one whose folder is gone; remove a worktree with `git worktree remove` once its branch has landed.",
].join("\n");

export default Plugin.define({
  id: "worktrees",
  effect: ctx => Effect.gen(function* () {
    const attached = new Set<string>();

    yield* ctx.session.hook("prompt", ({ sessionID }) => attached.has(sessionID)
      ? Effect.void
      : ctx.session.instructions.entry.put({ sessionID, key: "worktrees", value: text }).pipe(
        Effect.andThen(Effect.sync(() => attached.add(sessionID))),
        Effect.catch(error => Effect.logError(`worktrees plugin: cannot add the Worktrees section: ${String(error)}`)),
      ));
  }),
});
