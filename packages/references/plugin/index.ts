// Lists the references the last sync resolved in every session, read again at each prompt so a
// sync's new list reaches sessions already open. Writes nothing.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Effect, Result, Schema } from "effect";
import { Plugin } from "@opencode/plugin/effect";
import type { SessionDomain } from "@opencode/plugin/effect/session";
import { officeRootOf } from "@office/core/sdk/applied-settings";
import { officeOwner, parseResolved, resolvedPath } from "../resolved.ts";
import type { Resolved } from "../resolved.ts";

class ReferencesFileError extends Schema.TaggedError<ReferencesFileError>()("ReferencesFileError", {
  path: Schema.String,
  message: Schema.String,
}) {}

const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);

/** The file's text, or undefined before the first sync wrote it. */
const readList = Effect.fn("references.readList")(function* (path: string) {
  return yield* Effect.try({ try: () => existsSync(path) ? readFileSync(path, "utf8") : undefined, catch: error => new ReferencesFileError({ path, message: errorMessage(error) }) });
});

function line({ name, description, owner }: Resolved): string {
  const entry = description === undefined ? `- \`references/${name}/\`` : `- \`references/${name}/\`: ${description}`;

  return owner === officeOwner ? entry : `${entry} (package ${owner})`;
}

/** The session text: each reference, or why there is no list. */
function listing(office: string, text: string | undefined): string {
  const rows = text === undefined ? Result.succeed([]) : parseResolved(text);

  return [
    "# References (read-only checkouts; `office references update` refreshes them, `office workspace check` verifies origins)",
    "",
    ...Result.match(rows, {
      onFailure: message => [`${message}; check the reference inventory in the selected Home Manager generation`],
      onSuccess: list => (list.length === 0 ? ["None listed."] : list.map(row => existsSync(join(office, "references", row.name, ".git")) ? line(row) : `${line(row)} (not checked out here)`)),
    }),
  ].join("\n");
}

/** The host domains and methods this plugin calls: OpenCode passes the whole `Plugin.Context`, a test only these. */
export interface Host {
  readonly session: Pick<SessionDomain, "hook"> & { readonly instructions: { readonly entry: Pick<SessionDomain["instructions"]["entry"], "put"> } };
}

export default Plugin.define({
  id: "references",
  effect: (ctx: Host) => Effect.gen(function* () {
    const office = yield* Effect.orDie(officeRootOf(import.meta.dirname));
    const path = join(office, resolvedPath);
    // The text last attached to each session, so an unchanged list isn't announced again.
    const attached = new Map<string, string>();

    yield* ctx.session.hook("prompt", ({ sessionID }) => readList(path).pipe(
      Effect.map(text => listing(office, text)),
      Effect.flatMap(text => attached.get(sessionID) === text
        ? Effect.void
        : ctx.session.instructions.entry.put({ sessionID, key: "references", value: text }).pipe(Effect.andThen(Effect.sync(() => attached.set(sessionID, text))))),
      Effect.catch(error => Effect.logError(`references plugin: cannot list references: ${errorMessage(error)}`)),
    ));
  }),
});
