// The executable's own package API, shared Git rules and `effect`, regardless of what is on disk
// under @office/sdk or effect. Each process registers the redirects before its first definition is
// required.
import { Effect } from "effect";
import { ExecutorRequestError, Package, PackageError, Registry } from "../../../sdk/index.ts";
import { planCopy, stagingFolder } from "../../../sdk/copy-tree.ts";
import { highestTag } from "../../../sdk/git-tags.ts";
import { redactUrl } from "../../../sdk/redact-url.ts";

export { markedAccess as accessWithSdk } from "../../../sdk/mark.ts";

let registered = false;

/**
 * Registers the SDK modules backed by the executable. Idempotent. A definition's `effect` and
 * `effect/process` are the executable's too, so its Effects and office's share one copy and a
 * compiled office, which has no node_modules, still loads it.
 */
export const registerSdk = Effect.gen(function* () {
  if (registered) {
    return;
  }
  // Imported before the redirects exist, which would otherwise answer this import too. The
  // executable keeps both in a chunk of its own, parsed only by a process that reads a definition.
  const [effect, childProcesses] = yield* Effect.promise(() => Promise.all([import("effect"), import("effect/process")]));

  // Another fiber may have registered them while these were imported.
  if (registered) {
    return;
  }

  Bun.plugin({
    name: "@office/sdk",
    setup(build) {
      build.module("@office/sdk", () => ({ exports: { Package, Registry, PackageError, ExecutorRequestError }, loader: "object" }));
      build.module("@office/sdk/copy-tree", () => ({ exports: { planCopy, stagingFolder }, loader: "object" }));
      build.module("@office/sdk/git-tags", () => ({ exports: { highestTag }, loader: "object" }));
      build.module("@office/sdk/redact-url", () => ({ exports: { redactUrl }, loader: "object" }));
      build.module("effect", () => ({ exports: effect, loader: "object" }));
      build.module("effect/process", () => ({ exports: childProcesses, loader: "object" }));
    },
  });
  registered = true;
});

/** `module`'s default export, when `made` says the SDK made it. */
export function sdkDefault<T>(module: unknown, made: (value: unknown) => value is T): T | undefined {
  if ((typeof module !== "object" && typeof module !== "function") || module === null || !("default" in module)) {
    return undefined;
  }
  const exported = module.default;

  return made(exported) ? exported : undefined;
}
