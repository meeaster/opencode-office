import { Effect } from "effect";
import { Plugin } from "@opencode/plugin/effect";
import type { SessionDomain } from "@opencode/plugin/effect/session";

const text = [
  "# Scratch",
  "",
  "For throwaway work, create a dedicated, descriptively named subfolder under `scratch/` at the office root for each task, e.g. `scratch/import-timing/`. Clean up your own intermediate files when done with them. You may leave useful work for follow-up for a few days to about a week. There's no automatic cleanup or guarantee files will remain.",
  "",
  "Never rely on scratch paths in durable records such as knowledge articles or field notes. First save any evidence you need in a durable location and cite that copy.",
].join("\n");

export interface Host {
  readonly session: Pick<SessionDomain, "hook"> & { readonly instructions: { readonly entry: Pick<SessionDomain["instructions"]["entry"], "put"> } };
}

export default Plugin.define({
  id: "scratch",
  effect: (ctx: Host) => Effect.gen(function* () {
    const attached = new Set<string>();

    yield* ctx.session.hook("prompt", ({ sessionID }) => attached.has(sessionID)
      ? Effect.void
      : ctx.session.instructions.entry.put({ sessionID, key: "scratch", value: text }).pipe(
        Effect.andThen(Effect.sync(() => attached.add(sessionID))),
        Effect.catch(error => Effect.logError(`scratch plugin: cannot add the Scratch section: ${String(error)}`)),
      ));
  }),
});
