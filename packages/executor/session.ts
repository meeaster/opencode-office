// The apps a session is told about: the office's own `executor-apps/<slug>/` as they are now, the
// apps packages contributed at the last sync (which `sync` records, since a plugin gets no registry
// entries), and the catalog apps the settings list. The package's OpenCode plugin builds the text;
// it needs no platform services, so its reads are Node's, inside named Effects.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { Effect, Option, Schema } from "effect";

/** The office's own app sources, relative to the office root. */
export const rootFolder = "executor-apps";

/** Where `sync` records the contributed apps for sessions, in the office's uncommitted `.office/`. */
export const contributedFile = ".office/executor/contributed.json";

export const Contributed = Schema.Struct({ slug: Schema.String, owner: Schema.String, description: Schema.optionalKey(Schema.String) });

export type Contributed = typeof Contributed.Type;

/** An app folder's package.json, with only the fields office reads; other fields are left out. */
export const AppManifest = Schema.Struct({
  description: Schema.optionalKey(Schema.String),
  dependencies: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  executor: Schema.optionalKey(Schema.Struct({ title: Schema.optionalKey(Schema.String) })),
});

export type AppManifest = typeof AppManifest.Type;

/** What a session says of an app from its package.json: its description, else its Executor title. */
export function appDescription(manifest: AppManifest): string | undefined {
  const text = manifest.description;

  if (text !== undefined && text.trim()) {
    return text.trim();
  }

  return manifest.executor?.title;
}

const decodeManifest = Schema.decodeUnknownOption(Schema.fromJsonString(AppManifest));

const decodeRecord = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(Schema.Unknown)));

class ExecutorFileError extends Schema.TaggedError<ExecutorFileError>()("ExecutorFileError", {
  path: Schema.String,
  message: Schema.String,
}) {}

const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);

/** A file's text, or none when it can't be read. */
const readText = Effect.fn("executor.readText")(function* (path: string) {
  return yield* Effect.option(Effect.try({ try: () => readFileSync(path, "utf8"), catch: error => new ExecutorFileError({ path, message: errorMessage(error) }) }));
});

/** An app folder's description; none when its package.json is unfinished, which shouldn't take a session's text away. */
const description = (dir: string) => Effect.map(readText(join(dir, "package.json")), text => Option.getOrUndefined(Option.flatMap(text, decodeManifest).pipe(Option.map(appDescription))));

/** The office's own app folders by name: each folder of `executor-apps/` holding a `package.json`. */
const rootApps = Effect.fn("executor.rootApps")(function* (officeDir: string) {
  const dir = join(officeDir, rootFolder);

  if (!existsSync(dir)) {
    return [];
  }

  return yield* Effect.try({
    try: () => readdirSync(dir, { withFileTypes: true }).filter(entry => entry.isDirectory() && existsSync(join(dir, entry.name, "package.json"))).map(entry => entry.name).sort(),
    catch: error => new ExecutorFileError({ path: dir, message: errorMessage(error) }),
  });
});

/** What the last sync recorded: each well-formed app, or none when the record is missing or unreadable. */
const readContributed = (officeDir: string) => Effect.map(readText(join(officeDir, contributedFile)), text => Option.getOrElse(Option.flatMap(text, decodeRecord), (): ReadonlyArray<unknown> => []).filter(Schema.is(Contributed)));

const line = (name: string, text: string | undefined) => (text === undefined ? `- ${name}` : `- ${name}: ${text}`);

/** The session's section on Executor apps, or "" when the office has none. */
export const sessionText = Effect.fn("executor.sessionText")(function* (officeDir: string, catalogApps: ReadonlyArray<string>) {
  const lines = new Map(catalogApps.map(slug => [slug, `- \`${slug}\` (catalog)`]));

  for (const slug of yield* rootApps(officeDir)) {
    lines.set(slug, line(`\`${rootFolder}/${slug}/\``, yield* description(join(officeDir, rootFolder, slug))));
  }

  for (const app of yield* readContributed(officeDir)) {
    lines.set(app.slug, line(`\`${app.slug}\` (package ${app.owner})`, app.description));
  }

  if (lines.size === 0) {
    return "";
  }

  return [
    "# Executor apps",
    "",
    "Use Executor apps through `office-executor` by name (the last folder of an `executor-apps/` path, or the name given). To change an office app, edit its source in `executor-apps/` and run `office apps deploy`; a package's app follows its package's settings.",
    "",
    ...lines.values(),
  ].join("\n");
});
