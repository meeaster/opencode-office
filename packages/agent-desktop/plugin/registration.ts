import { realpathSync } from "node:fs";
import { join } from "node:path";
import { Deferred, Effect, Option, Ref, Result, Schedule, Schema, Stream } from "effect";
import type { Scope } from "effect";
import { Digest } from "effect/crypto";
import type { MCPDomain } from "@opencode/plugin/effect/mcp";
import { watchAppliedSettingsAs } from "@office/core/sdk/applied-settings";
import type { AppliedRecord } from "@office/core/tools/applied";
import { currentLink, readLocation, readRecord, resolveIn } from "@office/core/tools/applied";

const Settings = Schema.Struct({ version: Schema.String });

const linkTarget = (link: string) => Effect.try(() => realpathSync(link)).pipe(Effect.orElseSucceed(() => undefined));

/**
 * Registers the Windows agent-desktop MCP server while the office's applied release meets the
 * package's applied version, and reloads OpenCode's MCP servers when either changes. Runs until its
 * scope closes; registers nothing when the office has no tools folder yet.
 */
export const registerAgentDesktop = Effect.fn("agentDesktop.register")(function* (mcp: Pick<MCPDomain, "transform" | "reload">, packageDir: string, office: string): Effect.fn.Return<void, never, Scope.Scope> {
  const location = yield* readLocation(office).pipe(
    Effect.catch(error => Effect.logError(`agent-desktop plugin: cannot read the applied tools location: ${error.message}`).pipe(Effect.as(Option.none()))),
  );

  if (Option.isNone(location)) {
    return;
  }

  const digest = yield* Digest.Digest.pipe(Effect.provide(Digest.layerWebCrypto));
  const stateKey = (yield* digest.digestHex(Digest.sha256, new TextEncoder().encode(office))).slice(0, 16);
  const current = currentLink(location.value.tools);
  const version = yield* Ref.make(Option.none<string>());
  const read = yield* Deferred.make<void>();
  const reloadServers = mcp.reload();
  // OpenCode calls a transform synchronously; its reads run there, logging through OpenCode's logger.
  const run = Effect.runSyncWith(yield* Effect.context<never>());
  let lastTools: { tools: string; record: AppliedRecord } | undefined;

  yield* watchAppliedSettingsAs(office, "agent-desktop", Settings).pipe(
    Stream.runForEach(result => Result.match(result, {
      onFailure: error => Effect.logError(`agent-desktop plugin: cannot read the applied version: ${error.message}`),
      onSuccess: settings => Ref.set(version, Option.some(settings.version)).pipe(Effect.andThen(Effect.when(reloadServers, Deferred.isDone(read)))),
    }).pipe(Effect.andThen(Deferred.succeed(read, undefined)))),
    Effect.catch(error => Effect.logError(`agent-desktop plugin: stopped following the applied settings: ${error.message}`)),
    Effect.ensuring(Deferred.succeed(read, undefined)),
    Effect.forkScoped({ startImmediately: true }),
  );
  yield* Deferred.await(read);

  // Office up activates a release by switching the link to another generation.
  yield* Stream.fromEffectSchedule(linkTarget(current), Schedule.spaced("1500 millis")).pipe(
    Stream.changes,
    Stream.drop(1),
    Stream.runForEach(() => reloadServers),
    Effect.forkScoped({ startImmediately: true }),
  );

  yield* mcp.transform(editor => {
    const wanted = run(Ref.get(version));

    if (Option.isNone(wanted)) {
      return;
    }

    const next = run(readLocation(office).pipe(
      Effect.flatMap(Option.match({ onNone: () => Effect.succeed(undefined), onSome: found => Effect.map(readRecord(found.tools), record => ({ tools: found.tools, record })) })),
      Effect.map(Option.some),
      Effect.catch(error => Effect.logError(`agent-desktop plugin: cannot read the applied tools record: ${error.message}`).pipe(Effect.as(Option.none()))),
    ));

    if (Option.isSome(next)) {
      lastTools = next.value;
    }

    if (!lastTools) {
      return;
    }
    const tools = lastTools;

    // Verify the executable even when the applied record was temporarily unreadable.
    const exe = run(resolveIn(tools.record, { name: "agent-desktop-windows", minimum: wanted.value, bin: "agent-desktop.exe" }, tools.tools).pipe(
      Effect.map(Option.some),
      Effect.catch(error => Effect.logError(`agent-desktop plugin: cannot verify the applied executable: ${error.message}`).pipe(Effect.as(Option.none()))),
    ));

    if (Option.isNone(exe)) {
      return;
    }

    if (exe.value.status === "drifted") {
      run(Effect.logError(`agent-desktop plugin: ${exe.value.message}`));
    }

    if (exe.value.status !== "ready") {
      return;
    }

    editor.set("agent-desktop", {
      type: "local",
      command: ["/bin/bash", join(packageDir, "launch.sh"), exe.value.path, stateKey, "mcp"],
    });
  });
});
