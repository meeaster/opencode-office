// Gives every session the office's Executor apps: its own executor-apps/ as they are now, the apps
// packages contributed at the last sync and the catalog apps the applied settings list. The text is
// read again on each prompt and written to the session's `executor` instruction entry when it
// differs from what the session holds, which may be from before a restart; it is removed once there
// are no apps or the package is deselected.
//
// The office bundles it with the applied settings reader into the one index.js an office holds,
// leaving `effect` and `@opencode/plugin` to OpenCode.
import { Effect, Ref } from "effect";
import { Plugin } from "@opencode/plugin/effect";
import type { SessionDomain } from "@opencode/plugin/effect/session";
import { officeRootOf, readAppliedSettingsAs } from "@office/core/sdk/applied-settings";
import { sessionText } from "../session.ts";
import { settingsSchema } from "../settings.ts";

type Settings = typeof settingsSchema.Type;

type Applied = { readonly state: "unread" } | { readonly state: "withdrawn" } | { readonly state: "applied"; readonly settings: Settings };

type SessionID = Parameters<Plugin.Context["session"]["instructions"]["entry"]["list"]>[0]["sessionID"];

const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);

/** The host domains and methods this plugin calls: OpenCode passes the whole `Plugin.Context`, a test only these. */
export interface Host {
  readonly session: Pick<SessionDomain, "hook"> & { readonly instructions: { readonly entry: Pick<SessionDomain["instructions"]["entry"], "list" | "put" | "remove"> } };
}

export default Plugin.define({
  id: "executor",
  effect: (ctx: Host) => Effect.gen(function* () {
    const office = yield* Effect.orDie(officeRootOf(import.meta.dirname));
    // Unread until a read succeeds; withdrawn once the last sync deselected the package.
    const applied = yield* Ref.make<Applied>({ state: "unread" });
    // What each session's stored entry holds (undefined for none), once read or written here.
    const stored = new Map<string, string | undefined>();

    // The settings the last sync applied; any other failed read keeps the last good ones.
    const current = readAppliedSettingsAs(office, "executor", settingsSchema).pipe(
      Effect.flatMap(settings => Ref.set(applied, { state: "applied", settings })),
      Effect.catchTag("AppliedSettingsError", error => error.problem === "missing-package" ? Ref.set(applied, { state: "withdrawn" }) : Effect.fail(error)),
      Effect.catch(error => Effect.logError(`executor plugin: cannot read the applied settings: ${error.message}`)),
      Effect.andThen(Ref.get(applied)),
    );

    // A session this plugin hasn't seen may hold an entry from before a restart, or its parent's.
    const storedEntry = (sessionID: SessionID) => stored.has(sessionID)
      ? Effect.succeed(stored.get(sessionID))
      : Effect.map(ctx.session.instructions.entry.list({ sessionID }), entries => {
        const value = entries.find(entry => entry.key === "executor")?.value;

        return typeof value === "string" ? value : undefined;
      });

    yield* ctx.session.hook("prompt", ({ sessionID }) => Effect.gen(function* () {
      const now = yield* current;

      if (now.state === "unread") {
        return;
      }
      const text = now.state === "withdrawn" ? "" : yield* sessionText(office, now.settings.catalog_apps);
      const wanted = text === "" ? undefined : text;

      if ((yield* storedEntry(sessionID)) !== wanted) {
        yield* wanted === undefined
          ? ctx.session.instructions.entry.remove({ sessionID, key: "executor" })
          : ctx.session.instructions.entry.put({ sessionID, key: "executor", value: wanted });
      }

      stored.set(sessionID, wanted);
    }).pipe(Effect.catch(error => Effect.logError(`executor plugin: cannot list the Executor apps: ${errorMessage(error)}`))));
  }),
});
