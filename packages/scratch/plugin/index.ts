import { Effect } from "effect";
import { Plugin } from "@opencode/plugin/effect";
import type { SessionDomain } from "@opencode/plugin/effect/session";

const text = [
  "# Scratch",
  "",
  "Use a named folder per task under `scratch/` (e.g. `scratch/import-timing/`). Remove your intermediates; leave follow-up work for at most a week. No automatic cleanup or retention guarantee.",
  "",
  "For lasting records, copy evidence to a durable location and cite that copy, never a scratch path.",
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
