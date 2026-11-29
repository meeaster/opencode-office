// The executable's own package API, shared Git rules and `effect`, regardless of what is on disk
// under @office/sdk or effect. Each process registers the redirects before its first definition is
// required.
import type * as Effect from "effect";
import type * as EffectProcess from "effect/process";
import { ExecutorRequestError, Package, PackageError, Registry } from "../../../sdk/index.ts";
import { highestTag } from "../../../sdk/git-tags.ts";
import { redactUrl } from "../../../sdk/redact-url.ts";

export { markedAccess as accessWithSdk } from "../../../sdk/mark.ts";

type EffectModules = { effect: typeof Effect; childProcesses: typeof EffectProcess };

let modules: EffectModules | undefined;
let loading: Promise<void> | undefined;

/**
 * Loads the `effect` modules a definition gets from the executable: `effect` (its core modules,
 * platform services included) and `effect/process` (`ChildProcess`, `ChildProcessSpawner`), the
 * two a definition imports from. A process that reads definitions awaits it first. Imported, not
 * required, so the executable keeps them in a chunk of their own that a process reading no
 * definition never parses. Idempotent.
 */
export function loadEffect(): Promise<void> {
  loading ??= Promise.all([import("effect"), import("effect/process")]).then(([effect, childProcesses]) => {
    modules = { effect, childProcesses };
  });

  return loading;
}

function loadedEffect(): EffectModules {
  if (modules === undefined) throw new Error("it imports effect, which this office process hasn't loaded");

  return modules;
}

let registered = false;

/**
 * Registers the SDK modules backed by the executable. Idempotent. A definition's `effect` and
 * `effect/process` are the executable's too, so its Effects and office's share one copy and a
 * compiled office, which has no node_modules, still loads it.
 */
export function registerSdk() {
  if (registered) return;

  Bun.plugin({
    name: "@office/sdk",
    setup(build) {
      build.module("@office/sdk", () => ({ exports: { Package, Registry, PackageError, ExecutorRequestError }, loader: "object" }));
      build.module("@office/sdk/git-tags", () => ({ exports: { highestTag }, loader: "object" }));
      build.module("@office/sdk/redact-url", () => ({ exports: { redactUrl }, loader: "object" }));
      build.module("effect", () => ({ exports: loadedEffect().effect, loader: "object" }));
      build.module("effect/process", () => ({ exports: loadedEffect().childProcesses, loader: "object" }));
    },
  });
  registered = true;
}
