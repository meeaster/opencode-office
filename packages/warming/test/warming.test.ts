import { expect, test } from "bun:test";
import { Clock, DateTime, Effect, Option } from "effect";
import type { Schema, Scope } from "effect";
import { TestClock } from "effect/testing";
import { parseDuration } from "../duration.ts";
import { ledgerOf, withLedger } from "../plugin/cost.ts";
import type { Price, Totals } from "../plugin/cost.ts";
import { dayKey, makeWarming } from "../plugin/warming.ts";
import type { Message, Settings, Tokens, WarmingEvent } from "../plugin/warming.ts";

const warm: Tokens = { input: 4, output: 4, cache: { read: 14_000, write: 35 } };
const cold: Tokens = { input: 4, output: 4, cache: { read: 0, write: 14_000 } };

/** USD per million tokens. */
const opusPrices: ReadonlyArray<Price> = [{ input: 10, output: 20, cache: { read: 1, write: 12 } }];

/** What a reply with `tokens` costs at opusPrices. */
const priced = (tokens: Tokens) => (tokens.input * 10 + (tokens.output ?? 0) * 20 + tokens.cache.read + tokens.cache.write * 12) / 1_000_000;

const reply = (model: string, tokens: Tokens = warm): Message => {
  const [providerID, id] = model.split("/");

  return { type: "assistant", model: { providerID, id }, tokens };
};

const defaults: Settings = { cacheTTL: "5m", window: "30m", models: { "claude-agent/opus": {} } };

/** Runs `body` against a warming instance on TestClock, with sessions the test fills in. */
function run(settings: Settings, body: (harness: Harness) => Effect.Effect<void, unknown, Scope.Scope>) {
  return Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const sessions = new Map<string, { parentID?: string; model?: { providerID: string; id: string }; reverting?: boolean; archived?: boolean; metadata?: Schema.JsonObject; messages: Array<Message> }>();
    const events: Array<WarmingEvent> = [];
    const pings: Array<string> = [];
    const changes: Array<string> = [];
    let current = settings;
    let duringRead: Effect.Effect<void, unknown> = Effect.void;
    const stored = new Map<string, Totals>();
    const clock = yield* Clock.Clock;
    // A reply recorded without a time had its last request start now, as a short one does.
    const stamped = (message: Message): Message => message.type === "assistant" && !message.time ? { ...message, time: { created: DateTime.makeUnsafe(clock.currentTimeMillisUnsafe()) } } : message;
    // A plugin instance over the same stored sessions, as OpenCode loads it again after a restart.
    const instance = () => makeWarming({
      settings: Effect.sync(() => Option.some(current)),
      prices: model => Effect.succeed(model.id === "opus" ? opusPrices : undefined),
      storage: { get: key => Effect.sync(() => stored.get(key)), set: (key, value) => Effect.sync(() => { stored.set(key, value); }) },
      log: event => Effect.sync(() => { events.push(event); }),
      changed: id => Effect.sync(() => { changes.push(id); }),
      sessions: {
        info: id => Effect.sync(() => {
          const session = sessions.get(id);

          return { parentID: session?.parentID, model: session?.model, reverting: session?.reverting ?? false, archived: session?.archived, ledger: ledgerOf(session?.metadata, id) };
        }),
        messages: id => Effect.suspend(() => {
          const during = duringRead;

          duringRead = Effect.void;

          return during;
        }).pipe(Effect.andThen(Effect.sync(() => sessions.get(id)?.messages ?? []))),
        ping: id => Effect.sync(() => {
          pings.push(id);
          sessions.get(id)!.messages.push({ type: "synthetic", metadata: { warming: true } });
        }),
        record: (id, change) => Effect.sync(() => { sessions.get(id)!.metadata = withLedger(sessions.get(id)!.metadata, id, change); }),
      },
    });
    const warming = yield* instance();
    const harness: Harness = {
      warming,
      instance,
      events,
      pings,
      changes,
      metadata: id => sessions.get(id)?.metadata,
      today: () => stored.get(dayKey(clock.currentTimeMillisUnsafe())),
      duringRead: effect => { duringRead = effect; },
      session: (id, init) => { sessions.set(id, { messages: [], ...init }); },
      update: (id, change) => { Object.assign(sessions.get(id)!, change); },
      push: (id, message) => { sessions.get(id)!.messages.push(stamped(message)); },
      setSettings: next => { current = next; },
      // A finished turn: the session's last message is this reply, then the idle hook runs. A ping
      // that just went out is the turn's trigger; otherwise `trigger` is.
      turn: (id, message, trigger) => Effect.gen(function* () {
        const messages = sessions.get(id)!.messages;

        yield* warming.started(id);
        if (trigger !== undefined || messages.at(-1)?.type !== "synthetic") {
          messages.push(trigger ?? { type: "user" });
        }
        messages.push(stamped(message));
        yield* warming.idle(id);
        messages.push({ type: "idle" });
      }),
      ownerTurn: (id, message, on = warming) => Effect.gen(function* () {
        const messages = sessions.get(id)!.messages;

        yield* on.prompt(id);
        messages.push({ type: "user" }, stamped(message));
        yield* on.idle(id);
        messages.push({ type: "idle" });
      }),
      // A ping firing starts a turn the test then finishes.
      after: duration => TestClock.adjust(parseDuration(duration)!).pipe(Effect.andThen(Effect.yieldNow), Effect.andThen(Effect.yieldNow)),
      stops: () => events.flatMap(event => (event.type === "stop" ? [event.reason] : [])),
      arms: () => events.filter(event => event.type === "arm"),
    };

    yield* body(harness);
  }).pipe(Effect.provide(TestClock.layer()))));
}

type Warming = Effect.Success<ReturnType<typeof makeWarming>>;

interface Harness {
  readonly warming: Warming;
  readonly instance: () => Effect.Effect<Warming, never, Scope.Scope>;
  readonly events: Array<WarmingEvent>;
  readonly pings: Array<string>;
  readonly changes: Array<string>;
  readonly metadata: (id: string) => Schema.JsonObject | undefined;
  /** Today's totals as stored. */
  readonly today: () => Totals | undefined;
  /** Runs `effect` while warming next reads a session's messages, as a concurrent call would. */
  readonly duringRead: (effect: Effect.Effect<void, unknown>) => void;
  readonly session: (id: string, init?: { parentID?: string; metadata?: Schema.JsonObject }) => void;
  readonly update: (id: string, change: { model?: { providerID: string; id: string }; reverting?: boolean; archived?: boolean }) => void;
  readonly push: (id: string, message: Message) => void;
  readonly setSettings: (settings: Settings) => void;
  readonly turn: (id: string, message: Message, trigger?: Message) => Effect.Effect<void>;
  readonly ownerTurn: (id: string, message: Message, on?: Warming) => Effect.Effect<void>;
  readonly after: (duration: string) => Effect.Effect<void>;
  readonly stops: () => Array<string>;
  readonly arms: () => Array<WarmingEvent>;
}

test("durations read hours, minutes and seconds, and only positive ones", () => {
  expect(parseDuration("4m30s")).toBe(270_000);
  expect(parseDuration("30m")).toBe(1_800_000);
  expect(parseDuration("1h")).toBe(3_600_000);
  expect(parseDuration("60s")).toBe(60_000);
  for (const text of ["", "0s", "5", "1m1h", "4 minutes", "-1m"]) {
    expect(parseDuration(text)).toBeUndefined();
  }
});

test("arms only main sessions on listed models, and pings 30s before the cache expires", () => run(defaults, h => Effect.gen(function* () {
  h.session("main");
  h.session("child", { parentID: "main" });
  h.session("other");

  yield* h.ownerTurn("main", reply("claude-agent/opus"));
  yield* h.ownerTurn("child", reply("claude-agent/opus"));
  yield* h.ownerTurn("other", reply("claude-agent/sonnet"));
  expect(h.arms()).toEqual([{ type: "arm", sessionID: "main", model: "claude-agent/opus", delay: 270_000, interval: 270_000 }]);

  yield* h.after("4m29s");
  expect(h.pings).toEqual([]);
  yield* h.after("1s");
  expect(h.pings).toEqual(["main"]);
  yield* h.after("1h");
  expect(h.pings).toEqual(["main"]);
})));

test("the ping is due 30s before the cache expires, counted from the last request rather than the turn's end", () => run(defaults, h => Effect.gen(function* () {
  h.session("main");
  yield* h.warming.prompt("main");
  // The final request started at 0 and its reply streamed for 2m.
  const long = { ...reply("claude-agent/opus"), time: { created: DateTime.makeUnsafe(0) } };

  yield* h.after("2m");
  yield* h.turn("main", long);
  expect(h.arms()).toEqual([{ type: "arm", sessionID: "main", model: "claude-agent/opus", delay: 150_000, interval: 270_000 }]);
  yield* h.after("2m29s");
  expect(h.pings).toEqual([]);
  yield* h.after("1s");
  expect(h.pings).toEqual(["main"]);

  // The ping's own reply is the last request: the next one is due 4m30s after it was sent.
  yield* h.after("10s");
  yield* h.turn("main", { ...reply("claude-agent/opus"), time: { created: DateTime.makeUnsafe(270_000) } });
  expect(h.arms().at(-1)).toMatchObject({ delay: 260_000 });
})));

test("a turn that ended after its ping was due schedules nothing", () => run(defaults, h => Effect.gen(function* () {
  h.session("main");
  yield* h.warming.prompt("main");
  yield* h.after("5m");
  yield* h.turn("main", { ...reply("claude-agent/opus"), time: { created: DateTime.makeUnsafe(0) } });
  expect(h.arms()).toEqual([]);
  expect(h.events).toContainEqual({ type: "expired", sessionID: "main", interval: 270_000 });
  expect(h.stops()).toEqual([]);
  yield* h.after("1h");
  expect(h.pings).toEqual([]);
  expect((yield* h.warming.status("main")).state).toBe("idle");

  // The owner's next turn arms as usual.
  yield* h.ownerTurn("main", reply("claude-agent/opus"));
  expect(h.arms()).toHaveLength(1);
})));

test("a turn that ends exactly when its ping is due pings at once", () => run(defaults, h => Effect.gen(function* () {
  h.session("main");
  yield* h.warming.prompt("main");
  yield* h.after("4m30s");
  yield* h.turn("main", { ...reply("claude-agent/opus"), time: { created: DateTime.makeUnsafe(0) } });
  expect(h.arms()).toEqual([{ type: "arm", sessionID: "main", model: "claude-agent/opus", delay: 0, interval: 270_000 }]);
  yield* TestClock.adjust(0);
  yield* Effect.yieldNow;
  expect(h.pings).toEqual(["main"]);
})));

test("a model's own cacheTTL and window override the package-wide ones", () => run({
  cacheTTL: "5m",
  window: "30m",
  models: { "claude-agent/opus": {}, "claude-agent/fable": { cacheTTL: "2m30s", window: "3m" } },
}, h => Effect.gen(function* () {
  h.session("opus");
  h.session("fable");
  yield* h.ownerTurn("opus", reply("claude-agent/opus"));
  yield* h.ownerTurn("fable", reply("claude-agent/fable"));
  expect(h.arms().map(event => event.type === "arm" && event.interval)).toEqual([270_000, 120_000]);

  yield* h.after("2m");
  expect(h.pings).toEqual(["fable"]);
  // At 4m, a third ping at 4m would land past fable's 3m window.
  yield* h.turn("fable", reply("claude-agent/fable"));
  expect(h.stops()).toEqual(["window"]);
  yield* h.after("2m30s");
  expect(h.pings).toEqual(["fable", "opus"]);
})));

test("any execution starting cancels a pending ping", () => run(defaults, h => Effect.gen(function* () {
  h.session("main");
  yield* h.ownerTurn("main", reply("claude-agent/opus"));
  yield* h.after("4m");
  // A background result waking the session, not the owner.
  yield* h.warming.started("main");
  yield* h.after("10m");
  expect(h.pings).toEqual([]);
})));

test("only the owner's prompt restarts the window", () => run({ ...defaults, cacheTTL: "4m30s", window: "10m" }, h => Effect.gen(function* () {
  h.session("main");
  yield* h.ownerTurn("main", reply("claude-agent/opus"));
  yield* h.after("4m");
  expect(h.pings).toEqual(["main"]);
  yield* h.turn("main", reply("claude-agent/opus"));
  // A background result at 7m runs a turn without a prompt: the window still runs from 0, and a ping at 11m would miss it.
  yield* h.after("3m");
  yield* h.turn("main", reply("claude-agent/opus"));
  expect(h.stops()).toEqual(["window"]);
  yield* h.after("10m");
  expect(h.pings).toEqual(["main"]);

  yield* h.ownerTurn("main", reply("claude-agent/opus"));
  yield* h.after("4m");
  expect(h.pings).toEqual(["main", "main"]);
})));

test("a ping the owner joined counts as the owner's turn", () => run(defaults, h => Effect.gen(function* () {
  h.session("main");
  yield* h.ownerTurn("main", reply("claude-agent/opus"));
  yield* h.after("4m30s");
  expect(h.pings).toEqual(["main"]);
  // The owner's prompt arrives while the ping runs; one execution ends with their reply.
  h.push("main", reply("claude-agent/opus"));
  yield* h.ownerTurn("main", reply("claude-agent/opus", cold));
  expect(h.stops()).toEqual([]);
  expect(h.events.some(event => event.type === "pinged")).toBe(false);
  expect(h.arms()).toHaveLength(2);
  // The ping's own reply still counts, and the owner came back within the cache's lifetime.
  expect(ledgerOf(h.metadata("main"), "main")).toEqual({ off: false, pings: 1, spent: priced(warm), net: -priced(warm) });
})));

test("a ping that writes more cache than it reads stops warming until the owner's next prompt", () => run(defaults, h => Effect.gen(function* () {
  h.session("main");
  yield* h.ownerTurn("main", reply("claude-agent/opus"));
  yield* h.after("4m30s");
  yield* h.turn("main", reply("claude-agent/opus", cold));
  expect(h.events.filter(event => event.type === "pinged")).toEqual([{ type: "pinged", sessionID: "main", tokens: cold }]);
  expect(h.stops()).toEqual(["miss"]);
  yield* h.after("1h");
  expect(h.pings).toEqual(["main"]);

  yield* h.ownerTurn("main", reply("claude-agent/opus"));
  yield* h.after("4m30s");
  expect(h.pings).toEqual(["main", "main"]);
})));

test("a turn that compacted arms on its reply; one that ends on the summary arms nothing and stops nothing", () => run(defaults, h => Effect.gen(function* () {
  h.session("main");
  // Automatic compaction inside the owner's turn: the summary, then the retried step's reply.
  yield* h.warming.prompt("main");
  yield* h.turn("main", reply("claude-agent/opus"), { type: "compaction" });
  expect(h.arms()).toHaveLength(1);
  yield* h.after("4m30s");
  expect(h.pings).toEqual(["main"]);
  yield* h.turn("main", reply("claude-agent/opus"));

  // A manual /compact on the idle session: its execution cancels the pending ping, and the summary is the last message.
  yield* h.after("1m");
  yield* h.warming.started("main");
  h.push("main", { type: "compaction", model: { providerID: "claude-agent", id: "opus" } });
  yield* h.warming.idle("main");
  yield* h.after("10m");
  expect(h.pings).toEqual(["main"]);
  expect(h.arms()).toHaveLength(2);

  // Warming didn't stop: the next turn in the window, without a prompt, arms again.
  yield* h.turn("main", reply("claude-agent/opus"));
  yield* h.after("4m30s");
  expect(h.pings).toEqual(["main", "main"]);
  expect(h.stops()).toEqual([]);
})));

test("deleting a session stops its pending ping", () => run(defaults, h => Effect.gen(function* () {
  h.session("main");
  yield* h.ownerTurn("main", reply("claude-agent/opus"));
  yield* h.warming.deleted("main");
  yield* h.after("1h");
  expect(h.pings).toEqual([]);
  expect(h.stops()).toEqual(["deleted"]);
})));

test("archiving a session stops its pending ping until the owner prompts again", () => run(defaults, h => Effect.gen(function* () {
  h.session("main");
  yield* h.ownerTurn("main", reply("claude-agent/opus"));
  h.update("main", { archived: true });
  yield* h.warming.archived("main");
  yield* h.after("5m");
  expect(h.pings).toEqual([]);
  expect(h.stops()).toEqual(["archived"]);
  // Still inside the window: a background result's turn arms nothing, nor does a plugin's or
  // automation's prompt, which runs the prompt hook but leaves the session archived.
  yield* h.turn("main", reply("claude-agent/opus"), { type: "synthetic", metadata: { source: "shell" } });
  yield* h.ownerTurn("main", reply("claude-agent/opus"));
  yield* h.after("5m");
  expect(h.pings).toEqual([]);
  expect(h.arms()).toHaveLength(1);
  // Once unarchived, the owner's prompt starts warming again.
  h.update("main", { archived: false });
  yield* h.ownerTurn("main", reply("claude-agent/opus"));
  yield* h.after("4m30s");
  expect(h.pings).toEqual(["main"]);
})));

test("nothing is warmed before settings are applied", () => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
  const pings: Array<string> = [];
  const warming = yield* makeWarming({
    settings: Effect.succeed(Option.none()),
    log: () => Effect.void,
    changed: () => Effect.void,
    sessions: {
      info: () => Effect.succeed({ reverting: false, ledger: ledgerOf(undefined, "main") }),
      messages: () => Effect.succeed([reply("claude-agent/opus")]),
      ping: id => Effect.sync(() => { pings.push(id); }),
      record: () => Effect.void,
    },
    prices: () => Effect.succeed(undefined),
    storage: { get: () => Effect.void, set: () => Effect.void },
  });

  yield* warming.prompt("main");
  yield* warming.idle("main");
  yield* TestClock.adjust("1 hour" as const);
  expect(pings).toEqual([]);
})).pipe(Effect.provide(TestClock.layer()))));

test("a session whose owner hasn't prompted since the plugin loaded isn't warmed", () => run(defaults, h => Effect.gen(function* () {
  h.session("main");
  yield* h.turn("main", reply("claude-agent/opus"));
  yield* h.after("1h");
  expect(h.pings).toEqual([]);
})));

test("a turn something else joined after the ping isn't read as the ping's", () => run(defaults, h => Effect.gen(function* () {
  h.session("main");
  yield* h.ownerTurn("main", reply("claude-agent/opus"));
  yield* h.after("4m30s");
  // A background result joins the ping's execution and its reply ends the turn.
  yield* h.turn("main", reply("claude-agent/opus", cold), { type: "synthetic", metadata: { source: "shell" } });
  expect(h.stops()).toEqual([]);
  expect(h.events.some(event => event.type === "pinged")).toBe(false);
})));

test("a failed or interrupted execution cancels a ping its idle armed and leaves no ping flag behind", () => run(defaults, h => Effect.gen(function* () {
  h.session("main");
  yield* h.ownerTurn("main", reply("claude-agent/opus"));
  yield* h.warming.ended("main");
  yield* h.after("1h");
  expect(h.pings).toEqual([]);

  yield* h.ownerTurn("main", reply("claude-agent/opus"));
  yield* h.after("4m30s");
  yield* h.warming.ended("main");
  // The next turn's trigger is still the ping, but the ping's execution ended: its cold reply isn't read as a miss.
  yield* h.turn("main", reply("claude-agent/opus", cold));
  expect(h.stops()).toEqual([]);
})));

test("a turn that ends after the owner switched models, or with a revert staged, arms nothing", () => run(defaults, h => Effect.gen(function* () {
  h.session("main");
  h.update("main", { model: { providerID: "claude-agent", id: "sonnet" } });
  yield* h.ownerTurn("main", reply("claude-agent/opus"));
  h.update("main", { model: { providerID: "claude-agent", id: "opus" }, reverting: true });
  yield* h.ownerTurn("main", reply("claude-agent/opus"));
  yield* h.after("1h");
  expect(h.arms()).toEqual([]);
})));

test("a pending ping follows settings changed since it was armed", () => run(defaults, h => Effect.gen(function* () {
  h.session("main");
  yield* h.ownerTurn("main", reply("claude-agent/opus"));
  h.setSettings({ ...defaults, models: {} });
  yield* h.after("4m30s");
  expect(h.pings).toEqual([]);

  h.setSettings(defaults);
  yield* h.ownerTurn("main", reply("claude-agent/opus"));
  // The window shrinks below the ping's time after it was armed, as a computer asleep past it would find.
  h.setSettings({ ...defaults, window: "4m" });
  yield* h.after("4m30s");
  expect(h.pings).toEqual([]);
  expect(h.stops()).toEqual(["window"]);
})));

test("turning warming off cancels the pending ping, nothing arms while it is off, and a fresh instance keeps it off", () => run(defaults, h => Effect.gen(function* () {
  h.session("main", { metadata: { title: "kept", warming: { note: 1 } } });
  yield* h.ownerTurn("main", reply("claude-agent/opus"));
  yield* h.after("2m");
  yield* h.warming.set("main", false);
  expect(h.events.at(-1)).toEqual({ type: "set", sessionID: "main", on: false, cancelled: true });
  expect(h.metadata("main")).toEqual({ title: "kept", warming: { note: 1, off: true, pings: 0, spent: 0, net: 0, session: "main" } });
  yield* h.ownerTurn("main", reply("claude-agent/opus"));
  yield* h.after("1h");
  expect(h.pings).toEqual([]);
  expect(h.arms()).toHaveLength(1);

  const fresh = yield* h.instance();

  yield* h.ownerTurn("main", reply("claude-agent/opus"), fresh);
  yield* h.after("1h");
  expect(h.pings).toEqual([]);
  expect((yield* fresh.status("main")).state).toBe("off");
})));

test("turning warming on arms when the session is idle and its last request's cache is alive, and otherwise waits for a turn to end", () => run(defaults, h => Effect.gen(function* () {
  h.session("main", { metadata: { warming: { off: true } } });
  yield* h.ownerTurn("main", reply("claude-agent/opus"));
  yield* h.after("1m");
  expect(h.arms()).toEqual([]);
  // What OpenCode records after the idle hook ran.
  h.push("main", { type: "idle" });
  yield* h.warming.set("main", true);
  expect(h.metadata("main")).toEqual({ warming: { off: false, pings: 0, spent: 0, net: 0, session: "main" } });
  expect(h.arms()).toEqual([{ type: "arm", sessionID: "main", model: "claude-agent/opus", delay: 210_000, interval: 270_000 }]);
  yield* h.after("3m29s");
  expect(h.pings).toEqual([]);
  yield* h.after("1s");
  expect(h.pings).toEqual(["main"]);
  yield* h.turn("main", reply("claude-agent/opus"));

  // While a turn runs, turning on arms nothing until it ends.
  yield* h.warming.set("main", false);
  yield* h.warming.started("main");
  yield* h.warming.set("main", true);
  expect(h.arms()).toHaveLength(2);
  h.push("main", reply("claude-agent/opus"));
  yield* h.warming.idle("main");
  expect(h.arms()).toHaveLength(3);

  // Once the cache has expired, turning on schedules nothing.
  yield* h.warming.set("main", false);
  yield* h.after("10m");
  yield* h.warming.set("main", true);
  expect(h.events.at(-1)).toEqual({ type: "expired", sessionID: "main", interval: 270_000 });
  expect(h.arms()).toHaveLength(3);

  // A turn whose ping would land past the window pauses instead of arming when warming is turned on.
  yield* h.warming.set("main", false);
  yield* h.after("14m30s");
  yield* h.turn("main", reply("claude-agent/opus"));
  yield* h.warming.set("main", true);
  expect(h.stops()).toEqual(["window"]);
  expect(h.arms()).toHaveLength(3);
})));

const zero = { pings: 0, spent: 0, net: 0 };

test("the status tells each state apart", () => run({ ...defaults, cacheTTL: "4m30s", window: "10m" }, h => Effect.gen(function* () {
  h.session("main");
  h.update("main", { model: { providerID: "claude-agent", id: "opus" } });
  const status = () => h.warming.status("main");

  expect(yield* status()).toEqual({ state: "idle", models: ["claude-agent/opus"], cacheTTL: 270_000, interval: 240_000, session: zero, today: zero });
  yield* h.warming.prompt("main");
  yield* h.warming.started("main");
  expect(yield* status()).toEqual({ state: "running", models: ["claude-agent/opus"], cacheTTL: 270_000, interval: 240_000, windowEndsAt: 600_000, session: zero, today: zero });
  h.push("main", { type: "user" });
  h.push("main", reply("claude-agent/opus"));
  yield* h.warming.idle("main");
  expect(yield* status()).toEqual({ state: "scheduled", models: ["claude-agent/opus"], cacheTTL: 270_000, interval: 240_000, nextPingAt: 240_000, windowEndsAt: 600_000, session: zero, today: zero });
  yield* h.after("4m");
  expect((yield* status()).state).toBe("running");
  yield* h.turn("main", reply("claude-agent/opus"));
  // A ping at 8m would land inside the window; the next one, at 12m, wouldn't.
  yield* h.after("4m");
  yield* h.turn("main", reply("claude-agent/opus"));
  expect(yield* status()).toEqual({ state: "paused", models: ["claude-agent/opus"], cacheTTL: 270_000, interval: 240_000, windowEndsAt: 600_000, pausedBecause: "window", session: { pings: 2, spent: 2 * priced(warm), net: -2 * priced(warm) }, today: { pings: 2, spent: 2 * priced(warm), net: -2 * priced(warm) } });
  yield* h.warming.set("main", false);
  expect((yield* status()).state).toBe("off");

  h.session("cold");
  h.update("cold", { model: { providerID: "claude-agent", id: "opus" } });
  yield* h.ownerTurn("cold", reply("claude-agent/opus"));
  yield* h.after("4m");
  yield* h.turn("cold", reply("claude-agent/opus", cold));
  expect((yield* h.warming.status("cold")).pausedBecause).toBe("miss");
})));

test("a change is announced on arm, ping, cancel, stop and set", () => run(defaults, h => Effect.gen(function* () {
  h.session("main");
  const announced = (body: Effect.Effect<void, unknown>) => Effect.gen(function* () {
    h.changes.length = 0;
    yield* body;

    return h.changes.length > 0;
  });

  yield* h.warming.prompt("main");
  h.push("main", { type: "user" });
  h.push("main", reply("claude-agent/opus"));
  expect(yield* announced(h.warming.idle("main"))).toBe(true);
  expect(yield* announced(h.after("4m30s"))).toBe(true);
  expect(h.pings).toEqual(["main"]);
  yield* h.turn("main", reply("claude-agent/opus"));
  expect(yield* announced(h.warming.cancel("main"))).toBe(true);
  expect(yield* announced(h.warming.started("main"))).toBe(true);
  expect(yield* announced(h.warming.succeeded("main"))).toBe(true);
  expect((yield* h.warming.status("main")).state).toBe("idle");
  expect(yield* announced(h.warming.settingsChanged)).toBe(true);
  expect(yield* announced(h.warming.deleted("main"))).toBe(true);
  expect(yield* announced(h.warming.set("main", false))).toBe(true);
  expect(new Set(h.changes)).toEqual(new Set(["main"]));
})));

test("the owner's switch or a turn starting while warming reads a session wins over the read", () => run(defaults, h => Effect.gen(function* () {
  h.session("main");
  yield* h.warming.prompt("main");
  h.push("main", { type: "user" });
  h.push("main", reply("claude-agent/opus"));
  // Idle has read the metadata (on) when the owner turns warming off.
  h.duringRead(h.warming.set("main", false));
  yield* h.warming.idle("main");
  yield* h.after("1h");
  expect(h.pings).toEqual([]);
  expect((yield* h.warming.status("main")).state).toBe("off");

  // Turning on checks for a running turn, then reads; a turn starting in between gets no ping behind it.
  yield* h.warming.prompt("main");
  h.duringRead(h.warming.started("main"));
  yield* h.warming.set("main", true);
  yield* h.after("1h");
  expect(h.pings).toEqual([]);
  expect(h.arms()).toEqual([]);
})));

const ledger = (h: Harness, id = "main") => ledgerOf(h.metadata(id), id);

/** The owner's turn whose last request starts at 0, then `pings` pings, each a turn ending on a warm reply. */
const pinged = (h: Harness, pings: number, id = "main") => Effect.gen(function* () {
  h.session(id);
  yield* h.ownerTurn(id, reply("claude-agent/opus"));
  for (let ping = 0; ping < pings; ping++) {
    yield* h.after("4m30s");
    yield* h.turn(id, reply("claude-agent/opus"));
  }
});

test("a ping costs what OpenCode recorded, else its tokens at the model's prices, and nothing on a model without prices", () => run({ ...defaults, models: { "claude-agent/opus": {}, "claude-agent/sonnet": {} } }, h => Effect.gen(function* () {
  h.session("main");
  yield* h.ownerTurn("main", reply("claude-agent/opus"));
  yield* h.after("4m30s");
  yield* h.turn("main", { ...reply("claude-agent/opus"), cost: 0.02 });
  expect(ledger(h)).toEqual({ off: false, pings: 1, spent: 0.02, net: 0, gap: { start: 0, pings: 1, spent: 0.02 } });
  yield* h.after("4m30s");
  yield* h.turn("main", { ...reply("claude-agent/opus"), cost: 0 });
  expect(ledger(h).spent).toBeCloseTo(0.02 + priced(warm), 10);
  expect(ledger(h).gap).toEqual({ start: 0, pings: 2, spent: ledger(h).spent });

  h.session("sonnet");
  yield* h.ownerTurn("sonnet", reply("claude-agent/sonnet"));
  yield* h.after("4m30s");
  yield* h.turn("sonnet", reply("claude-agent/sonnet"));
  expect(ledger(h, "sonnet")).toMatchObject({ pings: 1, spent: 0 });
})));

test("a prompt after the cache would have expired settles the gap: the first request's cache reads at the write price less the read price, less the pings", () => run(defaults, h => Effect.gen(function* () {
  yield* pinged(h, 2);
  // The owner comes back at 12m; their first request reads 20,000 cached tokens.
  yield* h.after("3m");
  yield* h.ownerTurn("main", reply("claude-agent/opus", { input: 10, output: 10, cache: { read: 20_000, write: 50 } }));
  const avoided = (20_000 * (12 - 1)) / 1_000_000;
  const net = avoided - 2 * priced(warm);

  expect(ledger(h)).toEqual({ off: false, pings: 2, spent: 2 * priced(warm), net });
  expect(h.today()).toEqual({ pings: 2, spent: 2 * priced(warm), net });

  // The next gap starts from the owner's turn; one without pings settles nothing.
  yield* h.after("1m");
  yield* h.ownerTurn("main", reply("claude-agent/opus"));
  expect(ledger(h).net).toBe(net);
})));

test("a prompt within the cache's lifetime settles the gap at minus its pings", () => run(defaults, h => Effect.gen(function* () {
  yield* pinged(h, 1);
  yield* h.after("20s");
  yield* h.ownerTurn("main", reply("claude-agent/opus"));
  expect(ledger(h)).toEqual({ off: false, pings: 1, spent: priced(warm), net: -priced(warm) });
})));

test("warming stopping before a prompt settles the gap at minus its pings: window, off, archived and miss", async () => {
  const cases = {
    // The next ping, at 9m, would land past the 8m window.
    window: () => Effect.void,
    off: h => h.warming.set("main", false),
    archived: h => Effect.sync(() => h.update("main", { archived: true })).pipe(Effect.andThen(h.warming.archived("main"))),
    miss: h => h.after("4m30s").pipe(Effect.andThen(h.turn("main", reply("claude-agent/opus", cold)))),
  } satisfies Record<string, (h: Harness) => Effect.Effect<void, unknown>>;

  for (const [reason, stop] of Object.entries(cases)) {
    await run({ ...defaults, window: reason === "window" ? "8m" : "30m" }, h => Effect.gen(function* () {
      yield* pinged(h, 1);
      yield* stop(h);
      const spent = priced(warm) + (reason === "miss" ? priced(cold) : 0);

      expect(ledger(h), reason).toEqual({ off: reason === "off", pings: reason === "miss" ? 2 : 1, spent, net: -spent });
      expect(h.today()?.net, reason).toBe(-spent);
      // The owner's next prompt has no gap left to settle.
      yield* h.after("10m");
      yield* h.ownerTurn("main", reply("claude-agent/opus"));
      expect(ledger(h).net, reason).toBe(-spent);
    }));
  }
});

test("the ledger is merged into the session's metadata, and today's totals outlast the plugin instance", () => run(defaults, h => Effect.gen(function* () {
  h.session("main", { metadata: { title: "kept", warming: { note: 1 } } });
  yield* h.ownerTurn("main", reply("claude-agent/opus"));
  yield* h.after("4m30s");
  yield* h.turn("main", reply("claude-agent/opus"));
  yield* h.warming.set("main", false);
  expect(h.metadata("main")).toEqual({ title: "kept", warming: { note: 1, off: true, pings: 1, spent: priced(warm), net: -priced(warm), session: "main" } });

  const fresh = yield* h.instance();
  const today = { pings: 1, spent: priced(warm), net: -priced(warm) };

  expect(yield* fresh.status("main")).toMatchObject({ state: "off", session: today, today });
  h.session("other");
  expect((yield* fresh.status("other")).today).toEqual(today);
})));

test("before a session's first prompt, the status times it by the composer's model", () => run({ ...defaults, models: { "claude-agent/opus": {}, "claude-agent/fable": { cacheTTL: "2m30s" } } }, h => Effect.gen(function* () {
  h.session("new");
  expect(yield* h.warming.status("new")).toMatchObject({ cacheTTL: 300_000, interval: 270_000 });
  expect(yield* h.warming.status("new", { providerID: "claude-agent", id: "fable" })).toMatchObject({ cacheTTL: 150_000, interval: 120_000 });
  // Once the session has a model, its own wins.
  h.update("new", { model: { providerID: "claude-agent", id: "opus" } });
  expect(yield* h.warming.status("new", { providerID: "claude-agent", id: "fable" })).toMatchObject({ cacheTTL: 300_000, interval: 270_000 });
})));

test("a ping that finishes after warming was turned off counts against the net; turning off after the owner's prompt leaves the gap to their turn", () => run(defaults, h => Effect.gen(function* () {
  yield* pinged(h, 0);
  yield* h.after("4m30s");
  expect(h.pings).toEqual(["main"]);
  // Off while the ping runs: the gap settles at nothing spent so far, then the ping's reply arrives.
  yield* h.warming.set("main", false);
  yield* h.turn("main", reply("claude-agent/opus"));
  expect(ledger(h)).toEqual({ off: true, pings: 1, spent: priced(warm), net: -priced(warm) });
  expect(h.today()).toEqual({ pings: 1, spent: priced(warm), net: -priced(warm) });

  h.session("other");
  yield* h.ownerTurn("other", reply("claude-agent/opus"));
  yield* h.after("4m30s");
  yield* h.turn("other", reply("claude-agent/opus"));
  // The owner prompts after the cache would have expired, then turns warming off before their turn ends.
  yield* h.after("3m");
  yield* h.warming.prompt("other");
  yield* h.warming.set("other", false);
  yield* h.turn("other", reply("claude-agent/opus", { input: 1, output: 1, cache: { read: 10_000, write: 0 } }), { type: "user" });
  expect(ledger(h, "other").net).toBeCloseTo((10_000 * 11) / 1_000_000 - priced(warm), 12);
})));

test("the rebuild avoided is read from the prompt's first request, not a later one in the same turn", () => run(defaults, h => Effect.gen(function* () {
  yield* pinged(h, 1);
  yield* h.after("3m");
  yield* h.warming.prompt("main");
  h.push("main", { type: "user" });
  h.push("main", reply("claude-agent/opus", { input: 1, output: 1, cache: { read: 20_000, write: 0 } }));
  // The owner steers the turn; its next request reads more.
  h.push("main", { type: "user" });
  h.push("main", reply("claude-agent/opus", { input: 1, output: 1, cache: { read: 50_000, write: 0 } }));
  yield* h.warming.idle("main");
  expect(ledger(h).net).toBeCloseTo((20_000 * 11) / 1_000_000 - priced(warm), 12);
})));

test("prices that can't be read count as none: the gap still settles and the next ping still arms", () => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
  let metadata: Schema.JsonObject | undefined;
  const messages: Array<Message> = [];
  const stamp = (message: Message): Effect.Effect<Message> => Effect.map(Clock.currentTimeMillis, now => ({ ...message, time: { created: DateTime.makeUnsafe(now) } }));
  const warming = yield* makeWarming({
    settings: Effect.succeed(Option.some(defaults)),
    log: () => Effect.void,
    changed: () => Effect.void,
    prices: () => Effect.fail(new Error("models.dev is out of reach")),
    storage: { get: () => Effect.void, set: () => Effect.void },
    sessions: {
      info: () => Effect.sync(() => ({ reverting: false, ledger: ledgerOf(metadata, "main") })),
      messages: () => Effect.sync(() => messages),
      ping: () => Effect.sync(() => { messages.push({ type: "synthetic", metadata: { warming: true } }); }),
      record: (_id, change) => Effect.sync(() => { metadata = withLedger(metadata, "main", change); }),
    },
  });

  yield* warming.prompt("main");
  messages.push({ type: "user" }, yield* stamp(reply("claude-agent/opus")));
  yield* warming.idle("main");
  messages.push({ type: "idle" });
  yield* TestClock.adjust("270 seconds" as const);
  yield* Effect.yieldNow;
  messages.push(yield* stamp(reply("claude-agent/opus")));
  yield* warming.idle("main");
  messages.push({ type: "idle" });
  expect(ledgerOf(metadata, "main")).toMatchObject({ pings: 1, spent: 0, gap: { pings: 1 } });
  yield* TestClock.adjust("180 seconds" as const);
  yield* warming.prompt("main");
  messages.push({ type: "user" }, yield* stamp(reply("claude-agent/opus")));
  yield* warming.idle("main");
  expect(ledgerOf(metadata, "main")).toEqual({ off: false, pings: 1, spent: 0, net: 0 });
  expect((yield* warming.status("main")).state).toBe("scheduled");
})).pipe(Effect.provide(TestClock.layer()))));

test("a session whose button asked for its status hears of another session's pings", () => run(defaults, h => Effect.gen(function* () {
  h.session("watched");
  yield* h.warming.status("watched");
  yield* pinged(h, 0);
  h.changes.length = 0;
  yield* h.after("4m30s");
  yield* h.turn("main", reply("claude-agent/opus"));
  expect(h.changes).toContain("watched");
})));
