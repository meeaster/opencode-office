import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent, Location, Model } from "@opencode/plugin/effect";
import type { SessionDomain, SessionHooks } from "@opencode/plugin/effect/session";
import { DateTime, Effect, Queue, Schema, Stream } from "effect";

import { writeAppliedSnapshot } from "../../../src/applied-settings.ts";
import { bundlePlugin } from "../../../src/tool.ts";
import { run } from "../../../test/support/effect.ts";
import { hookHandler, importPlugin, MessageID, promptEvent, SessionID, startPlugin } from "../../../test/support/plugin-office.fixture.ts";
import type { Host } from "../plugin/index.ts";

type SessionInfo = Effect.Success<ReturnType<SessionDomain["get"]>>;

type SessionUpdate = Parameters<SessionDomain["update"]>[0];

type Handlers = Parameters<Host["rpc"]["register"]>[1];

type Followed = Parameters<Host["event"]["subscribe"]>[0]["types"][number];

// OpenCode's Money.USD, which @opencode/plugin doesn't export: the same brand on a finite number.
const usd = Schema.decodeSync(Schema.Finite.pipe(Schema.brand("Money.USD")));

const agent = Schema.decodeSync(Agent.ID)("build");

const opus = Schema.decodeSync(Model.Ref)({ providerID: "claude-agent", id: "opus", variant: "high" });

const noTokens = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } };

test("the plugin follows the applied settings and pings an idle main session with a described synthetic message", async () => {
  const office = realpathSync(mkdtempSync(join(tmpdir(), "warming-")));
  const hooks = new Map<string, (events: Partial<SessionHooks>) => Effect.Effect<void>>();
  const synthetic: Array<unknown> = [];
  const events = Effect.runSync(Queue.unbounded<{ type: string; data: { sessionID: string; reason?: string } }>());
  const registration = { dispose: Effect.void };
  const updates: Array<SessionUpdate> = [];
  const announced: Array<unknown> = [];
  const stored = new Map<string, Schema.Json>();
  let rpc: Handlers | undefined;
  const delivered = join(office, ".opencode/plugins/warming");
  const location = Schema.decodeUnknownSync(Location.Info)({ directory: office, project: { id: "global", directory: office, canonical: office } });
  const session = (id: SessionInfo["id"]): SessionInfo => {
    const now = DateTime.nowUnsafe();

    return {
      id,
      parentID: id === "ses_child" ? Schema.decodeSync(SessionID)("ses_main") : undefined,
      projectID: location.project.id,
      cost: usd(0),
      tokens: noTokens,
      time: { created: now, updated: now },
      location: { directory: location.directory },
      metadata: updates.findLast(update => update.sessionID === id)?.metadata ?? { title: "kept" },
    };
  };

  writeFileSync(join(office, "office.yaml"), "name: test\npackages: [warming]\n");
  mkdirSync(join(office, ".office/packages/warming"), { recursive: true });
  mkdirSync(delivered, { recursive: true });
  writeFileSync(join(delivered, "index.js"), await run(bundlePlugin("warming")));
  await run(writeAppliedSnapshot(office, { warming: { cacheTTL: "31s", window: "30m", models: { "claude-agent/opus": {}, "claude-agent/fable": { cacheTTL: "2m30s" } } } }));

  const plugin = await importPlugin<Host>(join(delivered, "index.js"));
  const close = await startPlugin(plugin, {
    session: {
      hook: (name, callback) => Effect.sync(() => {
        hooks.set(name, hookHandler(name, callback));

        return registration;
      }),
      get: ({ sessionID }) => Effect.sync(() => session(sessionID)),
      update: input => Effect.sync(() => { updates.push(input); }),
      context: () => Effect.sync(() => {
        const created = DateTime.nowUnsafe();

        return [
          { id: Schema.decodeSync(MessageID)("msg_user"), type: "user", text: "", time: { created } },
          { id: Schema.decodeSync(MessageID)("msg_reply"), type: "assistant", agent, model: opus, content: [], time: { created }, tokens: { input: 4, output: 4, reasoning: 0, cache: { read: 100, write: 1 } } },
        ];
      }),
      synthetic: input => Effect.sync(() => {
        synthetic.push(input);

        return { id: Schema.decodeSync(MessageID)("msg_ping"), sessionID: input.sessionID, time: { created: DateTime.nowUnsafe() }, type: "synthetic", payload: { text: input.text }, delivery: "queue" };
      }),
    },
    storage: { get: key => Effect.sync(() => stored.get(key)), set: (key, value) => Effect.sync(() => { stored.set(key, value); }) },
    model: { list: () => Effect.succeed({ location: Schema.decodeUnknownSync(Location.PublicRef)({ directory: office }), data: [] }) },
    rpc: { register: (_definition, handlers) => Effect.sync(() => {
      rpc = handlers;

      return { ...registration, events: { emit: (_name, data) => Effect.sync(() => { announced.push(data); }) } };
    }) },
    // Every event reaches the queue, as OpenCode publishes it; the plugin gets those of the types it follows.
    event: { subscribe: ({ types }) => Stream.fromQueue(events).pipe(Stream.filter((event): event is { type: Followed; data: { sessionID: string } } => types.some(type => type === event.type))) },
  });
  const hook = (name: "prompt" | "experimental.idle" | "context", id: string) => {
    const sessionID = Schema.decodeSync(SessionID)(id);
    const event: Partial<SessionHooks> = name === "prompt" ? { prompt: promptEvent(id) }
      : name === "context" ? { context: { sessionID, agent, model: opus, system: [], messages: [], options: {}, tools: {} } }
      : { "experimental.idle": { sessionID, background: [] } };

    return Effect.runPromise(hooks.get(name)?.(event) ?? Effect.die(`no ${name} hook`));
  };

  try {
    if (rpc === undefined) {
      throw new Error("the plugin registered no RPC");
    }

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

    expect<unknown>(updates.findLast(update => update.sessionID === "ses_main")).toEqual({ sessionID: "ses_main", metadata: { title: "kept", warming: { off: true, ...pinged, session: "ses_main" } } });
    expect(status).toMatchObject({ state: "off", models: ["claude-agent/fable", "claude-agent/opus"], session: pinged, today: { pings: 2, spent: 0, net: 0 } });
    expect([...stored.values()]).toEqual([{ pings: 2, spent: 0, net: 0 }]);
    expect(await Effect.runPromise(rpc.status({ sessionID: "ses_new", model: { providerID: "claude-agent", id: "fable" } }))).toMatchObject({ cacheTTL: 150_000, interval: 120_000 });
    expect(announced).toContainEqual({ sessionID: "ses_main" });
  } finally {
    await close();
    rmSync(office, { recursive: true, force: true });
  }
});
