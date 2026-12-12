import { Deferred, Effect, Option, Ref, Result, Schedule, Stream } from "effect";
import type { Scope } from "effect";
import type { Mcp } from "@opencode/plugin/effect";
import type { MCPDomain } from "@opencode/plugin/effect/mcp";
import { watchAppliedSettingsAs } from "@office/core/sdk/applied-settings";
import { selectionOf, Settings } from "./settings.ts";
import type { Connector, Selection } from "./settings.ts";

export type Catalog = { connectors: ReadonlyArray<Connector>; headers: Record<string, string>; base: string };

/** The servers a transform registers: the catalog's selected connectors while the direct route is on. */
function servers(selection: Selection, catalog: Catalog): Map<string, Mcp.ServerConfig> {
  const next = new Map<string, Mcp.ServerConfig>();

  if (!selection.direct) {
    return next;
  }

  for (const connector of catalog.connectors) {
    const enabled = selection.includes(connector);

    if (!enabled && !selection.showUnselected) {
      continue;
    }

    next.set(`chatgpt-${connector.slug}`, {
      type: "remote", url: `${catalog.base}/mcp/${encodeURIComponent(connector.id)}`, headers: catalog.headers, oauth: false, disabled: !enabled,
    });
  }

  return next;
}

/**
 * Registers the selected connectors as OpenCode MCP servers while the direct route is on, and
 * discovers them again whenever the applied settings change; a newer change interrupts a discovery
 * still running or waiting to retry. Runs until its scope closes.
 */
export const startDiscovery = Effect.fn("chatgptApps.startDiscovery")(function* <E extends { readonly message: string }>(mcp: Pick<MCPDomain, "transform" | "reload">, office: string, catalog: (selection: Selection) => Effect.Effect<Catalog, E>): Effect.fn.Return<void, never, Scope.Scope> {
  const selection = yield* Ref.make(Option.none<Selection>());
  const current = yield* Ref.make(Option.none<Catalog>());
  const read = yield* Deferred.make<void>();
  // OpenCode calls a transform synchronously.
  const run = Effect.runSyncWith(yield* Effect.context<never>());
  let last = new Map<string, Mcp.ServerConfig>();

  const discover = (settings: Selection) => Effect.gen(function* () {
    yield* Ref.set(current, Option.none());
    yield* mcp.reload();

    if (!settings.direct) {
      return;
    }
    yield* Ref.set(current, Option.some(yield* catalog(settings)));
    yield* mcp.reload();
  }).pipe(
    Effect.tapError(() => Effect.logWarning("chatgpt-apps: connector discovery failed; check the host bridge. Retrying in one minute.")),
    Effect.retry(Schedule.spaced("1 minute")),
  );

  yield* mcp.transform(editor => {
    const [settings, found] = run(Effect.all([Ref.get(selection), Ref.get(current)]));

    if (Option.isSome(settings)) {
      last = Option.match(found, { onNone: () => new Map(), onSome: catalog => servers(settings.value, catalog) });
    }

    for (const [name, server] of last) {
      editor.set(name, server);
    }
  });

  yield* watchAppliedSettingsAs(office, "chatgpt-apps", Settings).pipe(
    Stream.tap(result => Result.match(result, {
      onFailure: error => Effect.logError(`chatgpt-apps: cannot read the applied connector settings: ${error.message}`),
      onSuccess: settings => Ref.set(selection, Option.some(selectionOf(settings))),
    }).pipe(Effect.andThen(Deferred.succeed(read, undefined)))),
    Stream.filter(Result.isSuccess),
    Stream.switchMap(result => Stream.fromEffect(discover(selectionOf(result.success)))),
    Stream.runDrain,
    Effect.catch(error => Effect.logError(`chatgpt-apps: stopped following the applied settings: ${error.message}`)),
    Effect.ensuring(Deferred.succeed(read, undefined)),
    Effect.forkScoped({ startImmediately: true }),
  );
  yield* Deferred.await(read);
});
