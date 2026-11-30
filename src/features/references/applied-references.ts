// The references the last successful sync resolved, for what must not load packages: the office
// plugin's guidance and `office instructions`, the GitHub access planner before the first sync, and
// reference refresh. Sync writes the file after each switch of the package set; it records what was
// resolved, not what each package registered. Shared by the CLI and the installed office plugin.
import { lstatSync, readFileSync, readlinkSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { Effect, FileSystem, Result, Schema } from "effect";
import { decode, parseJson } from "../../parse.ts";
import { Name, type OfficeConfig, Repository, Text } from "../../schema.ts";

const referenceFile = ".office/resolved/references.json";

/** A reference and who resolved it: `office.yaml`, or the name of the package that added it. */
export type AppliedReference = typeof Repository.Type & { owner: string };

// Repository's fields, without the messages its mapping gives a wrong shape or a missing key.
const AppliedReferences = Schema.Struct({
  references: Schema.mutable(Schema.Array(Schema.Struct({ name: Name, url: Text, ref: Schema.optionalKey(Text), description: Schema.optionalKey(Text), owner: Schema.String.check(Schema.isMinLength(1)) }))),
}).check(
  Schema.makeFilter(({ references }) => {
    const names = references.map(reference => reference.name);
    const twice = [...new Set(names.filter((name, index) => names.indexOf(name) !== index))];

    return twice.length === 0 || `lists ${twice.map(name => `reference ${name}`).join(", ")} more than once`;
  }),
);

/**
 * The references the last sync applied: the file's rows, or office.yaml's own `references:` when
 * there is no file yet. A file that doesn't read is a problem naming it, never an empty list. Its
 * reads are Node's, in an Effect that needs no services: the office plugin, which OpenCode gives
 * none, reads it too.
 */
export const appliedReferences = Effect.fn("references.appliedReferences")(function* (dir: string, config: Pick<OfficeConfig, "references">) {
  const path = join(dir, referenceFile);
  const text = yield* Effect.sync(() => fileText(path));

  if (text === undefined) return Result.succeed(config.references.map(reference => ({ ...reference, owner: "office.yaml" })));
  const read = Result.flatMap(Result.mapError(Result.flatMap(text, parseJson), reason => [reason]), document => decode(AppliedReferences, document));
  const references: Result.Result<AppliedReference[], string[]> = Result.isSuccess(read) ? Result.succeed(read.success.references) : Result.fail(read.failure.map(message => `${referenceFile}: ${message}`));

  return references;
});

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const attempt = <A>(read: () => A) => Result.try({ try: read, catch: messageOf });

/** The text of the file at `path`, or why it can't be read; undefined when nothing is there. A link to nothing is an invalid entry, not a missing file. */
function fileText(path: string): Result.Result<string, string> | undefined {
  const entry = attempt(() => lstatSync(path, { throwIfNoEntry: false }));

  if (Result.isFailure(entry)) return Result.fail(entry.failure);

  if (entry.success === undefined) return undefined;
  const dangling = attempt(() => entry.success?.isSymbolicLink() === true && statSync(path, { throwIfNoEntry: false }) === undefined);

  if (Result.isFailure(dangling)) return Result.fail(dangling.failure);

  if (dangling.success) return Result.flatMap(attempt(() => readlinkSync(path)), target => Result.fail(`is a link to ${target}, which doesn't exist`));

  return attempt(() => readFileSync(path, "utf8"));
}

/**
 * Writes the applied references whole, by rename: whatever was at the path is replaced, never
 * written through. Fails with the platform's error, not OfficeError, which would bring office.ts
 * into the office plugin's bundle; its one caller reports any failure as a line.
 */
export const writeAppliedReferences = Effect.fn("references.writeAppliedReferences")(function* (dir: string, references: readonly AppliedReference[]) {
  const fs = yield* FileSystem.FileSystem;
  const path = join(dir, referenceFile);
  const staging = `${path}.${process.pid}.tmp`;
  const text = `${JSON.stringify({ references: references.map(({ name, url, ref, description, owner }) => ({ name, url, ref, description, owner })) }, null, 2)}\n`;

  yield* fs.makeDirectory(dirname(path), { recursive: true });
  yield* fs.writeFileString(staging, text, { flag: "wx" }).pipe(
    Effect.andThen(fs.rename(staging, path)),
    Effect.ensuring(fs.remove(staging, { force: true }).pipe(Effect.ignore)),
  );
});
