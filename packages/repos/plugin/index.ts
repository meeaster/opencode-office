// Gives every session the office's working repositories, as the settings the last sync applied
// declare them, and whether each checkout is here. The inventory is read again on each prompt and
// written to the session's `repos` instruction entry when it differs from what the session holds,
// which may be from before a restart; it is removed once there are no entries or the package is
// deselected. Without process services it runs no Git: a folder without `.git` is not a checkout
// here, and `office check` says more.
//
// The office bundles it with the applied settings reader into the one index.js an office holds,
// leaving `effect` and `@opencode/plugin` to OpenCode.
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { Effect, Ref, Schema } from "effect";
import { Plugin } from "@opencode/plugin/effect";
import type { SessionDomain } from "@opencode/plugin/effect/session";
import { officeRootOf, readAppliedSettingsAs } from "@office/sdk/applied-settings";
import { checkoutPath, checkoutRoot, settingsSchema } from "../settings.ts";
import type { Entry } from "../settings.ts";

class ReposFileError extends Schema.TaggedError<ReposFileError>()("ReposFileError", {
  path: Schema.String,
  message: Schema.String,
}) {}

type Settings = typeof settingsSchema.Type;

type Applied = { readonly state: "unread" } | { readonly state: "withdrawn" } | { readonly state: "applied"; readonly settings: Settings };

type SessionID = Parameters<Plugin.Context["session"]["instructions"]["entry"]["list"]>[0]["sessionID"];

const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);

/** What is at an entry's folder: nothing, a checkout (a folder holding `.git`), or something else. */
const found = Effect.fn("repos.found")(function* (office: string, entry: Entry) {
  const dir = join(office, checkoutRoot, entry.name);

  return yield* Effect.try({
    try: () => {
      if (!existsSync(dir)) {
        return "missing";
      }

      return statSync(dir).isDirectory() && existsSync(join(dir, ".git")) ? "checkout" : "other";
    },
    catch: error => new ReposFileError({ path: dir, message: errorMessage(error) }),
  });
});

/** The session text: every entry, in office.yaml's order, with whether its checkout is here; "" without entries. */
const inventory = Effect.fn("repos.inventory")(function* (office: string, entries: ReadonlyArray<Entry>) {
  if (entries.length === 0) {
    return "";
  }
  const lines = yield* Effect.forEach(entries, entry => Effect.map(found(office, entry), here => {
    const notes = [entry.url === undefined ? "local only" : "", here === "missing" ? "missing here" : here === "other" ? "not a checkout here" : ""].filter(Boolean);

    return `- \`${checkoutPath(entry.name)}\`: ${entry.description.trim()}${notes.length ? ` (${notes.join(", ")})` : ""}`;
  }));

  return [
    "# Working repositories",
    "",
    `The office's working repositories, declared under the \`repos\` package's \`settings.entries\` in \`office.yaml\`: checkouts under \`${checkoutRoot}/\` to edit, commit and push in. Paths are relative to the office root. Full \`office sync\` clones a missing one that has a URL and fetches the others without changing their branch, index or files; one without a URL is the owner's to create. A checkout's own instructions apply in sessions started inside it.`,
    "",
    ...lines,
  ].join("\n");
});

/** The host domains and methods this plugin calls: OpenCode passes the whole `Plugin.Context`, a test only these. */
export interface Host {
  readonly session: Pick<SessionDomain, "hook"> & { readonly instructions: { readonly entry: Pick<SessionDomain["instructions"]["entry"], "list" | "put" | "remove"> } };
}

export default Plugin.define({
  id: "repos",
  effect: (ctx: Host) => Effect.gen(function* () {
    const office = yield* Effect.orDie(officeRootOf(import.meta.dirname));
    // Unread until a read succeeds; withdrawn once the last sync deselected the package.
    const applied = yield* Ref.make<Applied>({ state: "unread" });
    // What each session's stored entry holds (undefined for none), once read or written here.
    const stored = new Map<string, string | undefined>();

    // The settings the last sync applied; any other failed read keeps the last good ones.
    const current = readAppliedSettingsAs(office, "repos", settingsSchema).pipe(
      Effect.flatMap(settings => Ref.set(applied, { state: "applied", settings })),
      Effect.catchTag("AppliedSettingsError", error => error.problem === "missing-package" ? Ref.set(applied, { state: "withdrawn" }) : Effect.fail(error)),
      Effect.catch(error => Effect.logError(`repos plugin: cannot read the applied settings: ${error.message}`)),
      Effect.andThen(Ref.get(applied)),
    );

    // A session this plugin hasn't seen may hold an entry from before a restart, or its parent's.
    const storedEntry = (sessionID: SessionID) => stored.has(sessionID)
      ? Effect.succeed(stored.get(sessionID))
      : Effect.map(ctx.session.instructions.entry.list({ sessionID }), entries => {
        const value = entries.find(entry => entry.key === "repos")?.value;

        return typeof value === "string" ? value : undefined;
      });

    yield* ctx.session.hook("prompt", ({ sessionID }) => Effect.gen(function* () {
      const now = yield* current;

      if (now.state === "unread") {
        return;
      }
      const text = now.state === "withdrawn" ? "" : yield* inventory(office, now.settings.entries);
      const wanted = text === "" ? undefined : text;

      if ((yield* storedEntry(sessionID)) !== wanted) {
        yield* wanted === undefined
          ? ctx.session.instructions.entry.remove({ sessionID, key: "repos" })
          : ctx.session.instructions.entry.put({ sessionID, key: "repos", value: wanted });
      }

      stored.set(sessionID, wanted);
    }).pipe(Effect.catch(error => Effect.logError(`repos plugin: cannot list the working repositories: ${errorMessage(error)}`))));
  }),
});
