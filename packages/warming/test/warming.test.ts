import { expect, test } from "bun:test";
import { Effect, Option } from "effect";
import { TestClock } from "effect/testing";
import { parseDuration } from "../duration.ts";
import { makeWarming, type Message, type Settings, type Tokens, type WarmingEvent } from "../plugin/warming.ts";

const warm: Tokens = { input: 4, cache: { read: 14_000, write: 35 } };
const cold: Tokens = { input: 4, cache: { read: 0, write: 14_000 } };

const reply = (model: string, tokens: Tokens = warm): Message => {
  const [providerID, id] = model.split("/");

  return { type: "assistant", model: { providerID, id }, tokens };
};

const defaults: Settings = { interval: "4m30s", window: "30m", models: { "claude-agent/opus": {} } };

/** Runs `body` against a warming instance on TestClock, with sessions the test fills in. */
function run(settings: Settings, body: (harness: Harness) => Effect.Effect<void, unknown>) {
  return Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const sessions = new Map<string, { parentID?: string; model?: { providerID: string; id: string }; reverting?: boolean; archived?: boolean; messages: Message[] }>();
    const events: WarmingEvent[] = [];
    const pings: string[] = [];
    let current = settings;
    const warming = yield* makeWarming({
      settings: Effect.sync(() => Option.some(current)),
      log: event => Effect.sync(() => { events.push(event); }),
      sessions: {
        info: id => Effect.sync(() => {
          const session = sessions.get(id);

          return { parentID: session?.parentID, model: session?.model, reverting: session?.reverting ?? false, archived: session?.archived };
        }),
        messages: id => Effect.succeed(sessions.get(id)?.messages ?? []),
        ping: id => Effect.sync(() => {
          pings.push(id);
          sessions.get(id)!.messages.push({ type: "synthetic", metadata: { warming: true } });
        }),
      },
    });
    const harness: Harness = {
      warming,
      events,
      pings,
      session: (id, init) => { sessions.set(id, { messages: [], ...init }); },
      update: (id, change) => { Object.assign(sessions.get(id)!, change); },
      push: (id, message) => { sessions.get(id)!.messages.push(message); },
      setSettings: next => { current = next; },
      // A finished turn: the session's last message is this reply, then the idle hook runs. A ping
      // that just went out is the turn's trigger; otherwise `trigger` is.
      turn: (id, message, trigger) => Effect.gen(function* () {
        const messages = sessions.get(id)!.messages;

        yield* warming.started(id);
        if (trigger !== undefined || messages.at(-1)?.type !== "synthetic") messages.push(trigger ?? { type: "user" });
        messages.push(message);
        yield* warming.idle(id);
      }),
      ownerTurn: (id, message) => Effect.gen(function* () {
        yield* warming.prompt(id);
        yield* harness.turn(id, message, { type: "user" });
      }),
      // A ping firing starts a turn the test then finishes.
      after: duration => TestClock.adjust(parseDuration(duration)!).pipe(Effect.andThen(Effect.yieldNow), Effect.andThen(Effect.yieldNow)),
      stops: () => events.filter(event => event.type === "stop").map(event => event.type === "stop" ? event.reason : ""),
      arms: () => events.filter(event => event.type === "arm"),
    };

    yield* body(harness);
  }).pipe(Effect.provide(TestClock.layer()))));
}

interface Harness {
  readonly warming: Effect.Success<ReturnType<typeof makeWarming>>;
  readonly events: WarmingEvent[];
  readonly pings: string[];
  readonly session: (id: string, init?: { parentID?: string }) => void;
  readonly update: (id: string, change: { model?: { providerID: string; id: string }; reverting?: boolean; archived?: boolean }) => void;
  readonly push: (id: string, message: Message) => void;
  readonly setSettings: (settings: Settings) => void;
  readonly turn: (id: string, message: Message, trigger?: Message) => Effect.Effect<void>;
  readonly ownerTurn: (id: string, message: Message) => Effect.Effect<void>;
  readonly after: (duration: string) => Effect.Effect<void>;
  readonly stops: () => string[];
  readonly arms: () => WarmingEvent[];
}

test("durations read hours, minutes and seconds, and only positive ones", () => {
  expect(parseDuration("4m30s")).toBe(270_000);
  expect(parseDuration("30m")).toBe(1_800_000);
  expect(parseDuration("1h")).toBe(3_600_000);
  expect(parseDuration("60s")).toBe(60_000);
  for (const text of ["", "0s", "5", "1m1h", "4 minutes", "-1m"]) expect(parseDuration(text)).toBeUndefined();
});

test("arms only main sessions on listed models, and pings after the interval", () => run(defaults, h => Effect.gen(function* () {
  h.session("main");
  h.session("child", { parentID: "main" });
  h.session("other");

  yield* h.ownerTurn("main", reply("claude-agent/opus"));
  yield* h.ownerTurn("child", reply("claude-agent/opus"));
  yield* h.ownerTurn("other", reply("claude-agent/sonnet"));
  expect(h.arms()).toEqual([{ type: "arm", sessionID: "main", model: "claude-agent/opus", interval: 270_000 }]);

  yield* h.after("4m29s");
  expect(h.pings).toEqual([]);
  yield* h.after("1s");
  expect(h.pings).toEqual(["main"]);
  yield* h.after("1h");
  expect(h.pings).toEqual(["main"]);
})));

test("a model's own interval and window override the package-wide ones", () => run({
  interval: "4m30s",
  window: "30m",
  models: { "claude-agent/opus": {}, "claude-agent/fable": { interval: "2m", window: "3m" } },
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

test("only the owner's prompt restarts the window", () => run({ ...defaults, interval: "4m", window: "10m" }, h => Effect.gen(function* () {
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
  yield* h.ownerTurn("main", reply("claude-agent/opus", cold));
  expect(h.stops()).toEqual([]);
  expect(h.events.some(event => event.type === "pinged")).toBe(false);
  expect(h.arms()).toHaveLength(2);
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
  const pings: string[] = [];
  const warming = yield* makeWarming({
    settings: Effect.succeed(Option.none()),
    log: () => Effect.void,
    sessions: { info: () => Effect.succeed({ reverting: false }), messages: () => Effect.succeed([reply("claude-agent/opus")]), ping: id => Effect.sync(() => { pings.push(id); }) },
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
