import { pathToFileURL } from "node:url";
import { Effect } from "effect";

import { loadSelection, Office, replayDeclaration, withSlot } from "../../sdk/selection.ts";
import { gatherInventory, problemLines } from "../gather.ts";
import { sameEffect, typedInventory } from "../loader/definitions/inventory.ts";
import { OfficeError } from "../office-error.ts";
import { verifyInstallation } from "../project/receipt.ts";
import type { Installation } from "../project/receipt.ts";
import { authoringPaths, fingerprint } from "./inputs.ts";
import { bindingSource, matchesBinding, readCompleted } from "./record.ts";
import type { Completed } from "./record.ts";

function refusal(detail: string) {
  return new OfficeError({ message: `Cannot replay applied callbacks: ${detail}; restore matching sources or run office sync` });
}

const restore = Effect.fnUntraced(function* (installation: Installation, record: Completed) {
  const paths = installation.collections.some(item => !item.commit) ? yield* authoringPaths(installation.root) : undefined;
  const modules = yield* Effect.forEach(record.packages, item => Effect.gen(function* () {
    const source = yield* bindingSource(installation, item, paths).pipe(
      Effect.mapError(error => refusal(`${item.id}: ${error.message}`)),
    );
    if (source.digest !== item.digest) {
      return yield* refusal(`${item.id}: package contents changed since sync`);
    }
    return { item, file: source.file };
  }), { concurrency: 4 });

  // Finish all drift checks before the first declaration can import any other package.
  for (const { file } of modules) {
    yield* sameEffect(file);
  }
  const selection = yield* Effect.tryPromise({
    try: () => loadSelection(async () => {
      const calls = [];
      for (const { item, file } of modules) {
        const url = pathToFileURL(file).href;
        const exports: unknown = await import(url);
        const call = replayDeclaration(url, exports, item.input);
        calls.push(item.slot ? withSlot(item.slot, call) : call);
      }
      return { default: Office.define(record.identity, Effect.all(calls, { discard: true })) };
    }, record.root),
    catch: cause => refusal(cause instanceof Error ? cause.message : String(cause)),
  });
  const selected = new Set(selection.packages.map(item => item.id));
  for (const [index, item] of record.packages.entries()) {
    const actual = selection.packages[index];
    if (!actual || !matchesBinding(actual, item, selected)) {
      return yield* refusal(`${item.id}: declaration or decoded settings differ from sync`);
    }
  }
  return selection;
});

/** The installation has already passed the launcher's applied graph and target checks. */
export const replaySelection = Effect.fn("application.replaySelection")(function* (installation: Installation) {
  return yield* restore(installation, yield* readCompleted(installation));
});

/** For consumers needing live callbacks only. Projected jobs read completed data directly. */
export const replayProject = Effect.fn("application.replayProject")(function* (source: string | Installation, purpose: "callbacks" | "up" = "callbacks") {
  const record = yield* readCompleted(source);
  const installation = typeof source === "string" ? yield* verifyInstallation(source, record) : source;
  if (installation.coreRevision !== record.coreRevision) {
    return yield* refusal("installed core revision changed since sync");
  }
  if (purpose === "up" && (yield* fingerprint(record.root)) !== record.fingerprint) {
    return yield* refusal("selection inputs changed since sync");
  }
  const selection = yield* restore(installation, record);
  const { office } = record;
  const { inventory, origins, access } = yield* typedInventory(office, selection.packages, installation.collections);
  const gather = yield* gatherInventory(office, inventory);
  if (!gather.complete) {
    return yield* refusal(problemLines(gather.problems).join("; "));
  }
  return { office, gather, selection, origins, access, installation, record };
}, Effect.catchTag("PlatformError", error => Effect.fail(refusal(error.message))));
