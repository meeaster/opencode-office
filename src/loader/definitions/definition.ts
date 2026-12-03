import { join } from "node:path";
import type { FileSystem } from "effect";
import { Effect, Result } from "effect";
import type { OptionalIntegration } from "./integrations.ts";
import { readPackageJson } from "../sources/manifest.ts";
import type { PackageJson } from "../sources/manifest.ts";
import { markedDefinition } from "../../../sdk/mark.ts";
import { effectDefinition } from "./effect-definition.ts";
import { registerSdk, sdkDefault } from "./sdk.ts";
import { parseManifest } from "../sources/manifest-schema.ts";
import type { PackageManifest } from "../sources/manifest-schema.ts";

type Definition = { manifest: PackageManifest; file: string; integrations: Array<OptionalIntegration> };

const definitionFailed = (file: string, error: { readonly message: string }): Result.Result<Definition, Array<string>> => Result.fail([`${file}: ${error.message}`]);

/**
 * Read one definition: the file the package's package.json names in `office.definition`, loaded
 * from `root` (the folder itself, or the set's link to it) after `verifyCopy` passes. `checked`
 * is its package.json as the definition gate read it, after verifying the copy, so neither is
 * done again.
 * Its optional integrations are listed from package.json; no integration module is imported here.
 */
export const readDefinition = Effect.fn("definitions.readDefinition")(function* (dir: string, name: string, where: string, { verifyCopy, checked, root = dir }: { verifyCopy?: Effect.Effect<unknown, { readonly message: string }, FileSystem.FileSystem>; checked?: PackageJson; root?: string } = {}) {
  // A pulled-in copy is checked against its record first, its package.json included.
  if (verifyCopy) {
    const verified = yield* Effect.result(verifyCopy);

    if (Result.isFailure(verified)) {
      return definitionFailed(where, verified.failure);
    }
  }

  const json = checked ? Result.succeed(checked) : yield* readPackageJson(dir, name);

  if (Result.isFailure(json)) {
    return Result.fail(json.failure.map(error => `${where}: ${error}`));
  }
  const { definition } = json.success;
  const file = `${where}/${definition}`;
  const path = join(root, definition);

  yield* registerSdk;
  // Bun imports external TypeScript in both the launcher and the executable; a module that throws
  // while it loads is the definition's problem.
  const loaded = yield* Effect.tryPromise({ try: async () => sdkDefault(await import(path), markedDefinition), catch: error => error instanceof Error ? error : new Error(String(error)) }).pipe(Effect.result);

  if (Result.isFailure(loaded)) {
    return definitionFailed(file, loaded.failure);
  }
  const document = loaded.success;

  if (document === undefined) {
    return Result.fail([`${file}: the definition must be the result of Package.define from @office/sdk`]);
  }
  const result = yield* Effect.try({ try: () => parseManifest(name, effectDefinition(name, document)), catch: error => error instanceof Error ? error : new Error(String(error)) }).pipe(Effect.result);

  if (Result.isFailure(result)) {
    return definitionFailed(file, result.failure);
  }

  if (Result.isFailure(result.success)) {
    return Result.fail(result.success.failure.map((error) => `${file}: ${error}`));
  }

  return Result.succeed({ manifest: result.success.success, file, integrations: [...json.success.integrations].map(([provider, module]) => ({ provider, module })) });
});
