import { join } from "node:path";
import { Effect, FileSystem, Result } from "effect";
import type { OptionalIntegration } from "./integrations.ts";
import { readPackageJson } from "../sources/manifest.ts";
import { effectDefinition as madeWithEffect, marked as madeWithSdk } from "../../../sdk/mark.ts";
import { effectDefinition, legacyDefinition } from "./effect-definition.ts";
import { registerSdk } from "./sdk.ts";
import { type PackageManifest, parseManifest } from "../sources/manifest-schema.ts";
import { plain } from "../../lib/plain.ts";
import type { Parsed } from "../../parse.ts";

type Definition = { manifest: PackageManifest; file: string; integrations: OptionalIntegration[] };

/**
 * Read one definition: the file the package's package.json names in `office.definition`, loaded
 * from `root` (the folder itself, or the set's link to it) after `verifyCopy` passes.
 * Its optional integrations are listed from package.json; no integration module is imported here.
 */
export const readDefinition = Effect.fn("definitions.readDefinition")(function* (dir: string, name: string, where: string, { verifyCopy, root = dir }: { verifyCopy?: Effect.Effect<unknown, { readonly message: string }, FileSystem.FileSystem>; root?: string } = {}) {
  const failed = (file: string, error: { readonly message: string }): Parsed<Definition> => ({ ok: false, errors: [`${file}: ${error.message}`] });

  // A pulled-in copy is checked against its record first, its package.json included.
  if (verifyCopy) {
    const verified = yield* Effect.result(verifyCopy);

    if (Result.isFailure(verified)) return failed(where, verified.failure);
  }

  const json = yield* plain(() => readPackageJson(dir, name));

  if (!json.ok) return { ok: false, errors: json.errors.map(error => `${where}: ${error}`) } satisfies Parsed<Definition>;
  const { definition } = json.value;
  const file = `${where}/${definition}`;
  const path = join(root, definition);

  yield* registerSdk;
  // Bun loads external TypeScript synchronously in both the launcher and the executable; a module
  // that throws while it loads is the definition's problem.
  const loaded = yield* Effect.try({ try: (): unknown => require(path).default, catch: error => error instanceof Error ? error : new Error(String(error)) }).pipe(Effect.result);

  if (Result.isFailure(loaded)) return failed(file, loaded.failure);
  const document = loaded.success;
  const kind = madeWithSdk(document);

  if (kind === undefined || !(document instanceof Object)) return { ok: false, errors: [`${file}: the definition must be the result of Package.define from @office/sdk`] } satisfies Parsed<Definition>;
  const result = yield* Effect.try({ try: () => parseManifest(name, madeWithEffect(document) ? effectDefinition(name, document) : legacyDefinition(name, document)), catch: error => error instanceof Error ? error : new Error(String(error)) }).pipe(Effect.result);

  if (Result.isFailure(result)) return failed(file, result.failure);

  if (!result.success.ok) return { ok: false, errors: result.success.errors.map((error) => `${file}: ${error}`) } satisfies Parsed<Definition>;

  return { ok: true, value: { manifest: result.success.value, file, integrations: [...json.value.integrations].map(([provider, module]) => ({ provider, module })) } } satisfies Parsed<Definition>;
});
