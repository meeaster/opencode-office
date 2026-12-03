// The executable's own package API, shared Git rules and `effect`, regardless of what is on disk
// under @office/sdk or effect. Each process registers the redirects before its first definition is
// required.
import { Effect } from "effect";
import type * as EffectModule from "effect";
import type * as EffectProcess from "effect/process";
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
export const registerSdk = Effect.sync(() => {
  if (registered) {
    return;
  }
  // Required before the redirects exist, which would otherwise answer this require too. The
  // executable keeps both in a chunk of its own, parsed only by a process that reads a definition.
  const effect: typeof EffectModule = require("effect");
  const childProcesses: typeof EffectProcess = require("effect/process");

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
