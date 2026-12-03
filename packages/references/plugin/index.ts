// Lists the references the last sync resolved in every session, read again at each prompt so a
// sync's new list reaches sessions already open. Writes nothing.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Effect, Result, Schema } from "effect";
import { Plugin } from "@opencode/plugin/effect";
import { officeRootOf } from "@office/sdk/applied-settings";
import { parseResolved, resolvedPath } from "../resolved.ts";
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

  return owner === "office.yaml" ? entry : `${entry} (package ${owner})`;
}

/** The session text: each reference, or why there is no list. */
export function listing(text: string | undefined): string {
  const rows = text === undefined ? Result.succeed([]) : parseResolved(text);

  return [
    "# References (desired read-only checkouts; `office sync` updates them, `office check` verifies origins)",
    "",
    ...Result.match(rows, {
      onFailure: message => [`${message}; office sync writes it again`],
      onSuccess: list => (list.length === 0 ? ["None listed."] : list.map(line)),
    }),
  ].join("\n");
}

export default Plugin.define({
  id: "references",
  effect: ctx => Effect.gen(function* () {
    const office = yield* Effect.orDie(officeRootOf(dirname(fileURLToPath(import.meta.url))));
    const path = join(office, resolvedPath);
    // The text last attached to each session, so an unchanged list isn't announced again.
    const attached = new Map<string, string>();

    yield* ctx.session.hook("prompt", ({ sessionID }) => readList(path).pipe(
      Effect.map(listing),
      Effect.flatMap(text => attached.get(sessionID) === text
        ? Effect.void
        : ctx.session.instructions.entry.put({ sessionID, key: "references", value: text }).pipe(Effect.andThen(Effect.sync(() => attached.set(sessionID, text))))),
      Effect.catch(error => Effect.logError(`references plugin: cannot list references: ${errorMessage(error)}`)),
    ));
  }),
});
