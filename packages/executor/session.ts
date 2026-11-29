// The apps a session is told about: the office's own `executor-apps/<slug>/` as they are when the
// session starts, the apps packages contributed at the last sync (which `sync` records, since a
// session gets no registry entries), and the catalog apps the settings list.
import { dirname, join } from "node:path";

import { Effect, FileSystem, Option, Schema } from "effect";
import type { Entry } from "@office/sdk";
import type { App } from "./handles.ts";
import { contributedFolder, readManifest, rootAppNames, rootFolder } from "./inventory.ts";

/** Where `sync` records the contributed apps for `session`, in the office's uncommitted `.office/`. */
const contributedFile = ".office/executor/contributed.json";

const Contributed = Schema.Struct({ slug: Schema.String, owner: Schema.String, description: Schema.optionalKey(Schema.String) });

type Contributed = typeof Contributed.Type;

/** An app's description from its package.json: its description, else its Executor title. */
const description = (dir: string) => readManifest(dir).pipe(
  Effect.map((manifest) => {
    const text = manifest.description;

    if (text !== undefined && text.trim()) return text.trim();

    return manifest.executor?.title;
  }),
  // An unfinished manifest should not take a session's instructions away.
  Effect.orElseSucceed(() => undefined),
);

/**
 * Records the contributed apps as this sync gathered them, leaving out any outside its package or
 * without package.json, which deploy names instead; succeeds with nothing to print.
 */
export const recordContributed = Effect.fn("executor.recordContributed")(function* (officeDir: string, entries: readonly Entry<App>[]) {
  const fs = yield* FileSystem.FileSystem;
  const apps: Contributed[] = [];

  for (const entry of entries) {
    const folder = yield* Effect.option(contributedFolder(officeDir, entry));

    if (Option.isNone(folder)) continue;
    const text = yield* description(folder.value.dir);

    apps.push(text === undefined ? { slug: entry.namespace, owner: entry.owner } : { slug: entry.namespace, owner: entry.owner, description: text });
  }

  const path = join(officeDir, contributedFile);

  yield* fs.makeDirectory(dirname(path), { recursive: true });
  yield* fs.writeFileString(path, `${JSON.stringify(apps, null, 2)}\n`);
});

const decodeRecord = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(Schema.Unknown)));

/** What the last sync recorded: each well-formed app, or none when the record is missing or unreadable. */
const readContributed = Effect.fnUntraced(function* (officeDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const apps = yield* fs.readFileString(join(officeDir, contributedFile)).pipe(Effect.flatMap(text => decodeRecord(text)), Effect.orElseSucceed((): readonly unknown[] => []));

  return apps.filter(Schema.is(Contributed));
});

const line = (name: string, text: string | undefined) => (text === undefined ? `- ${name}` : `- ${name}: ${text}`);

/** The session's section on Executor apps, or "" when the office has none. */
export const sessionText = Effect.fn("executor.sessionText")(function* (officeDir: string, catalogApps: readonly string[]) {
  const lines = new Map(catalogApps.map(slug => [slug, `- \`${slug}\` (catalog)`]));

  for (const slug of yield* rootAppNames(officeDir)) lines.set(slug, line(`\`${rootFolder}/${slug}/\``, yield* description(join(officeDir, rootFolder, slug))));

  for (const app of yield* readContributed(officeDir)) lines.set(app.slug, line(`\`${app.slug}\` (package ${app.owner})`, app.description));

  if (lines.size === 0) return "";

  return [
    "# Executor apps",
    "",
    "Use Executor apps through `office-executor` by name (the last folder of an `executor-apps/` path, or the name given). To change an office app, edit its source in `executor-apps/` and run `office apps deploy`; a package's app follows its package's settings.",
    "",
    ...lines.values(),
  ].join("\n");
});
