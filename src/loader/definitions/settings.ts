import { Ajv2020, type ValidateFunction } from "ajv/dist/2020.js";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SchemaIssue from "effect/SchemaIssue";
import type { EntrySchema, JsonValue } from "../../../sdk/index.ts";
import { EffectSettings, MalformedSettings, type PackageManifest } from "../sources/manifest-schema.ts";
import { jsonValue, type SettingValue } from "../../schema.ts";
import type { Parsed } from "../../parse.ts";
import type { ResolvedPackage } from "../sources/selection.ts";

/**
 * The package's settings in office.yaml checked against its own schema only, with the schema's
 * defaults applied: what `office down` gives a package's `down`, without the checks for its
 * compose file and system setup.
 */
export function schemaSettings({ entry }: Pick<ResolvedPackage, "entry">, manifest: PackageManifest, file: string): Parsed<Record<string, SettingValue>> {
  const path = `packages.${entry.name}.settings`;

  if (manifest.settings instanceof EffectSettings) return decodeSettings(manifest.settings, entry.settings ?? {}, path);
  const validator = settingsValidator(manifest.settings, file);

  if (!validator.ok) return validator;
  const validate = validator.value;
  const settings = structuredClone(entry.settings ?? {});

  if (validate(settings)) return { ok: true, value: settings };

  return { ok: false, errors: (validate.errors ?? []).map(issue => {
    const at = `${path}${issue.instancePath.replaceAll("/", ".")}`;

    if (issue.keyword === "additionalProperties") return `${at}.${String(issue.params.additionalProperty)}: the package declares no such setting; remove it from office.yaml`;

    if (issue.keyword === "required") return `${at}.${String(issue.params.missingProperty)}: is required; add it to office.yaml`;

    return `${at}: ${issue.message}`;
  }) };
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

/** office.yaml's `settings` decoded with a definition's struct: every issue, each naming its path in office.yaml. */
function decodeSettings({ schema }: EffectSettings, settings: Record<string, SettingValue>, path: string): Parsed<Record<string, SettingValue>> {
  const decoded = Schema.decodeUnknownResult(schema)(settings, strict);

  if (Result.isFailure(decoded)) {
    return { ok: false, errors: issues(decoded.failure.issue).map(({ message, at }) => {
      if (message === unexpected) return `${path}.${at}: the package declares no such setting; remove it from office.yaml`;

      if (message === missing) return `${path}.${at}: is required; add it to office.yaml`;

      return `${path}${at ? `.${at}` : ""}: ${message}`;
    }) };
  }

  const value = decoded.success;

  // The applied settings and every package's `Entry.settings` hold them as JSON.
  if (!jsonValue(value) || typeof value !== "object" || value === null || Array.isArray(value)) return { ok: false, errors: [`${path}: its schema must decode to JSON values`] };

  return { ok: true, value };
}

/**
 * An entry decoded with an Effect registry's schema, defaults applied, or the first issue as
 * `<path> <reason>`; an issue with the whole entry, such as a check across its fields, is its message alone.
 */
export function decodeEntry(schema: EntrySchema, value: unknown): { ok: true; value: unknown } | { ok: false; error: string } {
  const decoded = Schema.decodeUnknownResult(schema)(value, strict);

  if (Result.isSuccess(decoded)) return { ok: true, value: decoded.success };
  const [{ message, at }] = issues(decoded.failure.issue);

  if (at === "") return { ok: false, error: message };

  return { ok: false, error: message === unexpected ? `${at} is not declared` : message === missing ? `${at} is required` : `${at}: ${message}` };
}

// One Ajv for all package schemas. It registers no schema under its `$id`, so two
// packages can use the same one, and a `$ref` reaches only within its own schema, as with an Ajv
// of its own. Compiled validators are kept by schema text, so reading a package again reuses one.
const ajv = new Ajv2020({ useDefaults: true, allErrors: true, ownProperties: true, strict: false, validateFormats: false, addUsedSchema: false });
const validators = new Map<string, ValidateFunction>();

export function compileSchema(schema: { readonly [keyword: string]: JsonValue }): ValidateFunction {
  if (schema?.type !== "object") throw new Error('its root must have type: "object"');
  const text = JSON.stringify(schema);
  const validate = validators.get(text) ?? ajv.compile(schema);

  if ("$async" in validate) throw new Error("must be a synchronous schema");
  validators.set(text, validate);

  return validate;
}

/** The validator of a package's settings schema, or the problem, naming the file, with a root that isn't an object or an invalid schema. */
function settingsValidator(settings: Exclude<PackageManifest["settings"], EffectSettings>, file: string): Parsed<ValidateFunction> {
  if (settings instanceof MalformedSettings) return { ok: false, errors: [`${file}: settings: ${settings.problem}`] };

  try {
    return { ok: true, value: compileSchema(settings) };
  } catch (error) {
    return { ok: false, errors: [`${file}: settings: ${error instanceof Error ? error.message : String(error)}`] };
  }
}
