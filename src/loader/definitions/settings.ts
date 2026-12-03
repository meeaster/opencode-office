import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SchemaIssue from "effect/SchemaIssue";
import type { EntrySchema } from "../../../sdk/index.ts";
import { MalformedSettings } from "../sources/manifest-schema.ts";
import type { EffectSettings, PackageManifest } from "../sources/manifest-schema.ts";
import { jsonValue } from "../../schema.ts";
import type { SettingValue } from "../../schema.ts";
import type { ResolvedPackage } from "../sources/selection.ts";

/**
 * The package's settings in office.yaml checked against its own schema only, with the schema's
 * defaults applied: what `office down` gives a package's `down`, without the checks for its
 * compose file and system setup.
 */
export function schemaSettings({ entry }: Pick<ResolvedPackage, "entry">, manifest: PackageManifest, file: string): Result.Result<Record<string, SettingValue>, Array<string>> {
  if (manifest.settings instanceof MalformedSettings) {
    return Result.fail([`${file}: settings: ${manifest.settings.problem}`]);
  }

  return decodeSettings(manifest.settings, entry.settings ?? {}, `packages.${entry.name}.settings`);
}

const strict = { onExcessProperty: "error", errors: "all" } as const;

// The two kinds office words itself stand out from every message Effect writes.
const missing = "\0missing";
const unexpected = "\0unexpected";
const leaves = SchemaIssue.makeFormatterStandardSchemaV1({ leafHook: issue => issue._tag === "MissingKey" ? missing : issue._tag === "UnexpectedKey" ? unexpected : SchemaIssue.defaultLeafHook(issue) });

/** Each issue at the leaves of a decoding failure: Effect's message, or a marker for the two kinds, and its path joined with dots. */
function issues(issue: SchemaIssue.Issue) {
  return leaves(issue).issues.map(({ path = [], message }) => ({ message, at: path.map(key => String(typeof key === "object" ? key.key : key)).join(".") }));
}

// A struct without fields accepts any object, so it gets a rest that no key matches: every key is unexpected.
const noFields = Schema.StructWithRest(Schema.Struct({}), [Schema.Record(Schema.String.check(Schema.makeFilter(() => false)), Schema.Never)]);

/** office.yaml's `settings` decoded with a definition's struct: every issue, each naming its path in office.yaml. */
function decodeSettings({ schema }: EffectSettings, settings: Record<string, SettingValue>, path: string): Result.Result<Record<string, SettingValue>, Array<string>> {
  const decoded = Object.keys(schema.fields).length === 0 ? Schema.decodeUnknownResult(noFields)(settings, strict) : Schema.decodeUnknownResult(schema)(settings, strict);

  if (Result.isFailure(decoded)) {
    return Result.fail(issues(decoded.failure.issue).map(({ message, at }) => {
      if (message === unexpected) {
        return `${path}.${at}: the package declares no such setting; remove it from office.yaml`;
      }

      if (message === missing) {
        return `${path}.${at}: is required; add it to office.yaml`;
      }

      return `${path}${at ? `.${at}` : ""}: ${message}`;
    }));
  }

  const value = decoded.success;

  // The applied settings and every package's `Entry.settings` hold them as JSON.
  if (!jsonValue(value) || typeof value !== "object" || value === null || Array.isArray(value)) {
    return Result.fail([`${path}: its schema must decode to JSON values`]);
  }

  return Result.succeed(value);
}

/**
 * An entry decoded with an Effect registry's schema, defaults applied, or the first issue as
 * `<path> <reason>`; an issue with the whole entry, such as a check across its fields, is its message alone.
 */
export function decodeEntry(schema: EntrySchema, value: unknown): { ok: true; value: unknown } | { ok: false; error: string } {
  const decoded = Schema.decodeUnknownResult(schema)(value, strict);

  if (Result.isSuccess(decoded)) {
    return { ok: true, value: decoded.success };
  }
  const [{ message, at }] = issues(decoded.failure.issue);

  if (at === "") {
    return { ok: false, error: message };
  }

  return { ok: false, error: message === unexpected ? `${at} is not declared` : message === missing ? `${at} is required` : `${at}: ${message}` };
}
