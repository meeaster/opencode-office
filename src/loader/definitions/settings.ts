import { Ajv2020, type ValidateFunction } from "ajv/dist/2020.js";
import type { JsonValue } from "../../../sdk/index.ts";
import { MalformedSettings, type PackageManifest } from "../sources/manifest-schema.ts";
import type { SettingValue } from "../../schema.ts";
import type { Parsed } from "../../parse.ts";
import type { ResolvedPackage } from "../sources/selection.ts";

/**
 * The package's settings in office.yaml checked against its own schema only, with the schema's
 * defaults applied: what `office down` gives a package's `down`, without the checks for its
 * compose file and system setup.
 */
export function schemaSettings({ entry }: Pick<ResolvedPackage, "entry">, manifest: PackageManifest, file: string): Parsed<Record<string, SettingValue>> {
  const validator = settingsValidator(manifest, file);

  if (!validator.ok) return validator;
  const validate = validator.value;
  const settings = structuredClone(entry.settings ?? {});
  const path = `packages.${entry.name}.settings`;

  if (validate(settings)) return { ok: true, value: settings };

  return { ok: false, errors: (validate.errors ?? []).map(issue => {
    const at = `${path}${issue.instancePath.replaceAll("/", ".")}`;

    if (issue.keyword === "additionalProperties") return `${at}.${String(issue.params.additionalProperty)}: the package declares no such setting; remove it from office.yaml`;

    if (issue.keyword === "required") return `${at}.${String(issue.params.missingProperty)}: is required; add it to office.yaml`;

    return `${at}: ${issue.message}`;
  }) };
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
function settingsValidator(manifest: PackageManifest, file: string): Parsed<ValidateFunction> {
  if (manifest.settings instanceof MalformedSettings) return { ok: false, errors: [`${file}: settings: ${manifest.settings.problem}`] };

  try {
    return { ok: true, value: compileSchema(manifest.settings) };
  } catch (error) {
    return { ok: false, errors: [`${file}: settings: ${error instanceof Error ? error.message : String(error)}`] };
  }
}
