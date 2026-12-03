import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Plugin } from "@opencode/plugin/effect";
import { DateTime, Effect, Queue, Stream } from "effect";

import { writeAppliedSnapshot } from "../../../src/applied-settings.ts";
import { bundlePlugin } from "../../../src/tool.ts";
import { run } from "../../../test/support/effect.ts";
import { effectPluginContext, importPlugin, startPlugin } from "../../../test/support/plugin-office.fixture.ts";

test("the plugin follows the applied settings and pings an idle main session with a described synthetic message", async () => {
  const office = realpathSync(mkdtempSync(join(tmpdir(), "warming-")));
  const hooks = new Map<string, (event: { sessionID: string }) => Effect.Effect<void>>();
  const synthetic: Array<unknown> = [];
  const events = Effect.runSync(Queue.unbounded<{ type: string; data: { sessionID: string; reason?: string } }>());
  const registration = { dispose: Effect.void };
  const updates: Array<{ sessionID: string; metadata: unknown }> = [];
  const announced: Array<unknown> = [];
  const stored = new Map<string, unknown>();
  let rpc: Record<string, (input: unknown) => Effect.Effect<unknown>> = {};
  const delivered = join(office, ".opencode/plugins/warming");

  writeFileSync(join(office, "office.yaml"), "name: test\npackages: [warming]\n");
  mkdirSync(join(office, ".office/packages/warming"), { recursive: true });
  mkdirSync(delivered, { recursive: true });
  writeFileSync(join(delivered, "index.js"), await run(bundlePlugin("warming")));
  await run(writeAppliedSnapshot(office, { warming: { cacheTTL: "31s", window: "30m", models: { "claude-agent/opus": {}, "claude-agent/fable": { cacheTTL: "2m30s" } } } }));

  const plugin = await importPlugin<Plugin.Plugin>(join(delivered, "index.js"));
  const close = await startPlugin(plugin, {
    ...effectPluginContext({
      session: {
        hook: (name, callback) => Effect.sync(() => {
          // SAFETY: The plugin's hooks read only sessionID.
          hooks.set(String(name), callback as never);

          return registration;
        }),
        get: ({ sessionID }) => Effect.succeed({ id: sessionID, parentID: sessionID === "ses_child" ? "ses_main" : undefined, time: {}, metadata: updates.findLast(update => update.sessionID === sessionID)?.metadata ?? { title: "kept" } } as never),
        update: input => Effect.sync(() => { updates.push(input as never); }) as never,
        context: () => Effect.succeed([{ type: "user" }, { type: "assistant", time: { created: DateTime.nowUnsafe() }, model: { providerID: "claude-agent", id: "opus", variant: "high" }, tokens: { input: 4, output: 4, reasoning: 0, cache: { read: 100, write: 1 } } }] as never),
        synthetic: input => Effect.sync(() => { synthetic.push(input); }) as never,
      },
    }),
    // SAFETY: The plugin keeps today's totals with get and set.
    storage: { get: (key: string) => Effect.sync(() => stored.get(key)), set: (key: string, value: unknown) => Effect.sync(() => { stored.set(key, value); }) } as never,
    // SAFETY: The plugin lists models for their prices.
    model: { list: () => Effect.succeed({ data: [] }) } as never,
    // SAFETY: The plugin subscribes to session events and reads type and data.sessionID.
    // SAFETY: The plugin registers one definition and emits its events.
    rpc: { register: (_definition: unknown, handlers: typeof rpc) => Effect.sync(() => {
      rpc = handlers;

      return { ...registration, events: { emit: (_name: string, data: unknown) => Effect.sync(() => { announced.push(data); }) } };
    }) } as never,
    event: { subscribe: ({ types }: { types: ReadonlyArray<string> }) => Stream.fromQueue(events).pipe(Stream.filter(event => types.includes(event.type))) } as never,
  });
  const hook = (name: string, sessionID: string) => Effect.runPromise(hooks.get(name)?.({ sessionID }) ?? Effect.die(`no ${name} hook`));

  try {
    // An automatic compaction inside the owner's turn doesn't stop warming: the turn's idle arms.
    await hook("prompt", "ses_compacting");
    Effect.runSync(Queue.offer(events, { type: "session.execution.started", data: { sessionID: "ses_compacting" } }));
    Effect.runSync(Queue.offer(events, { type: "session.compaction.started", data: { sessionID: "ses_compacting", reason: "auto" } }));
    await Bun.sleep(50);
    await hook("experimental.idle", "ses_compacting");
    await hook("prompt", "ses_child");
    await hook("experimental.idle", "ses_child");
    for (const sessionID of ["ses_main", "ses_started", "ses_context", "ses_model", "ses_revert", "ses_archived"]) {
      await hook("prompt", sessionID);
      await hook("experimental.idle", sessionID);
    }
    await Bun.sleep(300);
    // Each cancels its session's pending ping: an execution, a model request in a continued one, a model change, a staged revert, archiving.
    Effect.runSync(Queue.offer(events, { type: "session.execution.started", data: { sessionID: "ses_started" } }));
    await hook("context", "ses_context");
    Effect.runSync(Queue.offer(events, { type: "session.model.selected", data: { sessionID: "ses_model" } }));
    Effect.runSync(Queue.offer(events, { type: "session.revert.staged", data: { sessionID: "ses_revert" } }));
    Effect.runSync(Queue.offer(events, { type: "session.archived", data: { sessionID: "ses_archived" } }));
    await Bun.sleep(1000);
    expect(synthetic).toEqual(["ses_compacting", "ses_main"].map(sessionID => ({
      sessionID,
      text: `<warming>Cache keep-alive. Reply "ok" and use no tools.</warming>`,
      description: "Cache keep-alive",
      metadata: { warming: true },
      resume: true,
    })));

    // The button's switch: metadata merged into what the session has, and a change announced for the session.
    announced.length = 0;
    const status = await Effect.runPromise(rpc.set({ sessionID: "ses_main", on: false }));
    // Each ping counted in its session's metadata and in today's totals in the plugin's storage.
    const pinged = { pings: 1, spent: 0, net: 0 };

    expect(updates.findLast(update => update.sessionID === "ses_main")).toEqual({ sessionID: "ses_main", metadata: { title: "kept", warming: { off: true, ...pinged, session: "ses_main" } } });
    expect(status).toMatchObject({ state: "off", models: ["claude-agent/fable", "claude-agent/opus"], session: pinged, today: { pings: 2, spent: 0, net: 0 } });
    expect([...stored.values()]).toEqual([{ pings: 2, spent: 0, net: 0 }]);
    expect(await Effect.runPromise(rpc.status({ sessionID: "ses_new", model: { providerID: "claude-agent", id: "fable" } }))).toMatchObject({ cacheTTL: 150_000, interval: 120_000 });
    expect(announced).toContainEqual({ sessionID: "ses_main" });
  } finally {
    await close();
    rmSync(office, { recursive: true, force: true });
  }
});
