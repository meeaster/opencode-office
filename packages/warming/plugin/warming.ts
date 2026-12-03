import type { SessionRequestMessage } from "@opencode/plugin/effect/session";
import { Clock, Context, DateTime, Effect, FiberMap, Layer, Option, Semaphore } from "effect";
import { margin, parseDuration } from "../duration.ts";
import { estimate, rebuildAvoided, totalsOf } from "./cost.ts";
import type { Ledger, ModelRef, Price, Totals, Usage } from "./cost.ts";
import type { WarmingStatus } from "./rpc.ts";

export interface Settings {
  readonly cacheTTL: string;
  readonly window: string;
  readonly models: { readonly [model: string]: { readonly cacheTTL?: string; readonly window?: string } };
}


export type Tokens = Usage;

/** The fields of a stored session message warming reads. */
export interface Message {
  readonly type: string;
  readonly model?: { readonly providerID: string; readonly id: string };
  readonly tokens?: Tokens;
  /** What the request cost in USD, as the endpoint reported it or OpenCode priced it; 0 when neither could. */
  readonly cost?: number;
  readonly metadata?: SessionRequestMessage["metadata"];
  /** An assistant message is created when its model request starts. */
  readonly time?: { readonly created: DateTime.Utc };
}

/** What warming reads of a session: its parent, the model selected for its next turn, whether a revert is staged, whether it is archived, and warming's ledger in its metadata. */
export interface SessionInfo {
  readonly parentID?: string;
  readonly model?: ModelRef;
  readonly reverting: boolean;
  readonly archived?: boolean;
  readonly ledger: Ledger;
}

/** The session calls warming makes. */
export interface Sessions {
  readonly info: (sessionID: string) => Effect.Effect<SessionInfo, unknown>;
  readonly messages: (sessionID: string) => Effect.Effect<ReadonlyArray<Message>, unknown>;
  readonly ping: (sessionID: string) => Effect.Effect<void, unknown>;
  /** Changes warming's ledger (the owner's switch, pings, spend and net) in the session's metadata. */
  readonly record: (sessionID: string, change: (ledger: Ledger) => Ledger) => Effect.Effect<void, unknown>;
}

/** The plugin's own durable storage, for today's totals across sessions. */
export interface Storage {
  readonly get: (key: string) => Effect.Effect<unknown>;
  readonly set: (key: string, value: Totals) => Effect.Effect<void>;
}

export type StopReason = "window" | "miss" | "deleted" | "archived";

export type WarmingEvent =
  | { readonly type: "arm"; readonly sessionID: string; readonly model: string; readonly delay: number; readonly interval: number }
  | { readonly type: "expired"; readonly sessionID: string; readonly interval: number }
  | { readonly type: "ping"; readonly sessionID: string }
  | { readonly type: "pinged"; readonly sessionID: string; readonly tokens?: Tokens }
  | { readonly type: "ping-failed"; readonly sessionID: string; readonly error: unknown }
  | { readonly type: "stop"; readonly sessionID: string; readonly reason: StopReason }
  | { readonly type: "set"; readonly sessionID: string; readonly on: boolean; readonly cancelled: boolean };

export const pingText = `<warming>Cache keep-alive. Reply "ok" and use no tools.</warming>`;

export interface Timing {
  readonly cacheTTL: number;
  /** From the last request to its ping. */
  readonly interval: number;
  readonly window: number;
}

const timingOf = (cacheTTL: number | undefined, window: number | undefined): Timing | undefined =>
  cacheTTL === undefined || window === undefined || cacheTTL <= margin ? undefined : { cacheTTL, interval: cacheTTL - margin, window };

/** The timing for `model` (`provider/model`) in milliseconds, or undefined when it isn't listed. */
export function timingFor(settings: Settings, model: string): Timing | undefined {
  if (!Object.hasOwn(settings.models, model)) {
    return undefined;
  }
  const own = settings.models[model];

  return timingOf(parseDuration(own.cacheTTL ?? settings.cacheTTL), parseDuration(own.window ?? settings.window));
}

/**
 * The session's last turn: the message that started it and the assistant reply it ended with. OpenCode records an
 * `idle` message once the idle hook has run, so a turn read later ends before it.
 */
function lastTurn(all: ReadonlyArray<Message>) {
  const end = all.findLastIndex(message => message.type !== "idle");
  const messages = all.slice(0, end + 1);
  const reply = messages.at(-1);

  if (reply?.type !== "assistant") {
    return {};
  }
  const trigger = messages.findLast(message => message.type !== "assistant" && message.type !== "idle");

  return { trigger, reply };
}

const isPing = (message: Message | undefined) => message?.type === "synthetic" && message.metadata?.warming === true;

const untilIdle = (all: ReadonlyArray<Message>) => all.slice(0, all.findLastIndex(message => message.type !== "idle") + 1);

/** The replies of the session's last ping: the assistant messages right after it. */
function pingReplies(all: ReadonlyArray<Message>): ReadonlyArray<Message> {
  const messages = untilIdle(all);
  const ping = messages.findLastIndex(isPing);
  const end = messages.findIndex((message, index) => index > ping && message.type !== "assistant");

  return ping < 0 ? [] : messages.slice(ping + 1, end < 0 ? undefined : end);
}

/** The first request after the owner's first prompt in the session's last turn, which starts after the idle before it. */
function firstRequest(all: ReadonlyArray<Message>): Message | undefined {
  const messages = untilIdle(all);
  const turn = messages.slice(messages.findLastIndex(message => message.type === "idle") + 1);
  const prompt = turn.findIndex(message => message.type === "user");

  return prompt < 0 ? undefined : turn.slice(prompt + 1).find(message => message.type === "assistant");
}

const pad = (value: number) => String(value).padStart(2, "0");

/** The storage key of the local day `millis` falls on. */
export function dayKey(millis: number): string {
  const date = new Date(millis);

  return `totals/${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

const add = (totals: Totals, change: Partial<Totals>): Totals => ({ pings: totals.pings + (change.pings ?? 0), spent: totals.spent + (change.spent ?? 0), net: totals.net + (change.net ?? 0) });

export interface WarmingOptions {
  readonly sessions: Sessions;
  /** A model's prices, for a request OpenCode recorded no cost for; undefined when none are known. */
  readonly prices: (model: ModelRef) => Effect.Effect<ReadonlyArray<Price> | undefined, unknown>;
  readonly storage: Storage;
  readonly settings: Effect.Effect<Option.Option<Settings>>;
  readonly log: (event: WarmingEvent) => Effect.Effect<void>;
  /** The session's status may have changed: a ping armed, sent or cancelled, a turn started or ended, a stop or the owner's switch. */
  readonly changed: (sessionID: string) => Effect.Effect<void>;
}

/**
 * Per-session keep-alive timers. The plugin feeds it OpenCode's hooks and events; it reads time
 * from Effect's Clock, so tests drive it with TestClock.
 */
export const makeWarming = Effect.fn("warming.make")(function* (options: WarmingOptions) {
  const { sessions, log, changed, storage } = options;
  const scope = yield* Effect.scope;
  // Metadata and today's totals are read, changed and written whole: one change at a time.
  const lock = yield* Semaphore.make(1);
  const timers = yield* FiberMap.make<string>();
  // When the owner last prompted each session: the window runs from there.
  const windows = new Map<string, number>();
  const stopped = new Map<string, StopReason>();
  const warming = new Set<string>();
  // Sessions whose running turn is a ping; the owner's prompt joining it makes it theirs.
  const pinging = new Set<string>();
  // Sessions with a turn running, whatever started it.
  const running = new Set<string>();
  // The pending ping of each armed session: when it lands and the window it was armed in.
  const scheduled = new Map<string, { readonly at: number; readonly timing: Timing; readonly windowEndsAt: number }>();
  // The owner's switch as set since the plugin loaded, which a metadata read begun before it may not show yet.
  const switches = new Map<string, boolean>();
  const isOff = (sessionID: string, info: SessionInfo) => switches.get(sessionID) ?? info.ledger.off;
  // When the owner prompted, for each session whose idle gap the turn's first request settles.
  const prompted = new Map<string, number>();
  // Sessions whose running ping the owner's prompt joined: the turn's end still counts the ping's replies.
  const joined = new Set<string>();

  // Sessions whose button has asked for their status: their today row follows every session's pings.
  const watched = new Set<string>();
  const known = () => new Set([...windows.keys(), ...switches.keys(), ...watched]);

  /** Every session's today row may have changed. */
  const announceAll = Effect.suspend(() => Effect.forEach(known(), changed, { discard: true }));

  const record = (sessionID: string, change: (ledger: Ledger) => Ledger) => lock.withPermit(sessions.record(sessionID, change));

  const addToday = (change: Partial<Totals>) => lock.withPermit(Effect.gen(function* () {
    const key = dayKey(yield* Clock.currentTimeMillis);

    yield* storage.set(key, add(totalsOf(yield* storage.get(key)), change));
  }));

  const accounting = (sessionID: string) => <A, E>(effect: Effect.Effect<A, E>) => effect.pipe(
    Effect.catchCause(cause => Effect.logWarning(`warming: cannot count the cost of ${sessionID}`, cause)),
  );

  /** A model's prices; none when they can't be read, as when models.dev is out of reach with no copy saved. */
  const pricesOf = (model: ModelRef) => options.prices(model).pipe(
    Effect.catchCause(cause => Effect.logWarning(`warming: cannot read the prices of ${model.providerID}/${model.id}`, cause).pipe(Effect.as(undefined))),
  );

  /** What a request cost: as recorded, else estimated from its tokens and the model's prices. */
  const costOf = Effect.fnUntraced(function* (message: Message) {
    if (message.cost !== undefined && message.cost > 0) {
      return message.cost;
    }
    if (!message.tokens || !message.model) {
      return 0;
    }
    const prices = yield* pricesOf(message.model);

    return prices === undefined ? 0 : estimate(prices, message.tokens);
  });

  /** A ping went out: one more in the session, its gap and today. The gap opens at the request before it. */
  const sent = (sessionID: string, lastRequest: number) => Effect.all([
    record(sessionID, ledger => ({ ...ledger, pings: ledger.pings + 1, gap: { ...(ledger.gap ?? { start: lastRequest, pings: 0, spent: 0 }), pings: (ledger.gap?.pings ?? 0) + 1 } })),
    addToday({ pings: 1 }),
  ], { discard: true }).pipe(Effect.andThen(announceAll), accounting(sessionID));

  /**
   * A ping's replies, counted as spent in the session, its gap and today. One that finished after a stop settled its
   * gap counts against the net straight away.
   */
  const spend = (sessionID: string, replies: ReadonlyArray<Message>) => Effect.gen(function* () {
    let spent = 0;
    let settled = false;

    for (const reply of replies) {
      spent += yield* costOf(reply);
    }
    if (spent === 0) {
      return;
    }
    yield* record(sessionID, ledger => {
      settled = ledger.gap === undefined;

      return { ...ledger, spent: ledger.spent + spent, ...(ledger.gap ? { gap: { ...ledger.gap, spent: ledger.gap.spent + spent } } : { net: ledger.net - spent }) };
    });
    yield* addToday(settled ? { spent, net: -spent } : { spent });
    yield* announceAll;
  }).pipe(accounting(sessionID));

  /** Settles the session's open gap: its net is the rebuild avoided less what its pings spent. */
  const settle = (sessionID: string, avoidedFor: (gap: NonNullable<Ledger["gap"]>) => number) => Effect.gen(function* () {
    let settled: { readonly pings: number; readonly spent: number; readonly avoided: number } | undefined;

    yield* record(sessionID, ({ gap, ...ledger }) => {
      if (gap === undefined) {
        return ledger;
      }
      settled = { pings: gap.pings, spent: gap.spent, avoided: avoidedFor(gap) };

      return { ...ledger, net: ledger.net + settled.avoided - gap.spent };
    });
    if (settled === undefined) {
      return;
    }
    const net = settled.avoided - settled.spent;

    yield* addToday({ net });
    yield* announceAll;
  }).pipe(accounting(sessionID));

  /**
   * The owner's turn settles the gap before it. When the gap outlived the cache, the turn's first request would have
   * rewritten what it read from the cache; otherwise the cache would have survived without warming.
   */
  const settleByPrompt = (sessionID: string, info: SessionInfo, promptedAt: number, first: Message) => Effect.gen(function* () {
    const gap = info.ledger.gap;
    const settings = yield* options.settings;

    if (gap === undefined || Option.isNone(settings)) {
      return;
    }
    const model = first.model ?? info.model;
    const ttl = (model ? timingFor(settings.value, `${model.providerID}/${model.id}`) : undefined)?.cacheTTL ?? parseDuration(settings.value.cacheTTL) ?? 0;
    // Prices are looked up only when the gap outlived the cache.
    const prices = promptedAt - gap.start > ttl && first.model && first.tokens ? yield* pricesOf(first.model) : undefined;
    const avoided = prices && first.tokens ? rebuildAvoided(prices, first.tokens) : 0;

    yield* settle(sessionID, () => avoided);
  }).pipe(accounting(sessionID));

  /** Warming stopped before the owner prompted: the gap saved nothing. */
  const settleByStop = (sessionID: string) => settle(sessionID, () => 0);

  /** Cancels the session's pending ping, and says whether there was one. */
  const cancel = Effect.fnUntraced(function* (sessionID: string) {
    const pending = scheduled.delete(sessionID);

    yield* FiberMap.remove(timers, sessionID);
    if (pending) {
      yield* changed(sessionID);
    }

    return pending;
  });

  const stop = Effect.fnUntraced(function* (sessionID: string, reason: StopReason) {
    yield* cancel(sessionID);
    stopped.set(sessionID, reason);
    pinging.delete(sessionID);
    // A deleted session has no metadata left to settle in.
    if (reason !== "deleted") {
      yield* settleByStop(sessionID);
    }
    if (warming.delete(sessionID) || reason === "window") {
      yield* log({ type: "stop", sessionID, reason });
    }
    yield* changed(sessionID);
  });

  /** The session's timing now, or undefined when its model is no longer listed or settings aren't applied. */
  const timing = (model: string) => Effect.map(options.settings, settings => Option.isSome(settings) ? timingFor(settings.value, model) : undefined);

  const ping = (sessionID: string, model: string, expiresAt: number, lastRequest: number) => Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const current = yield* timing(model);
    const start = windows.get(sessionID);

    // Settings may have changed, or the computer slept, since the timer was armed.
    if (current === undefined || start === undefined) {
      return yield* changed(sessionID);
    }
    if (now > start + current.window) {
      return yield* stop(sessionID, "window");
    }
    if (now >= expiresAt) {
      return yield* log({ type: "expired", sessionID, interval: current.interval }).pipe(Effect.andThen(changed(sessionID)));
    }
    pinging.add(sessionID);
    yield* log({ type: "ping", sessionID });
    yield* changed(sessionID);
    yield* sessions.ping(sessionID);
    yield* sent(sessionID, lastRequest);
  }).pipe(Effect.catchCause(cause => Effect.sync(() => pinging.delete(sessionID)).pipe(Effect.andThen(log({ type: "ping-failed", sessionID, error: cause })), Effect.andThen(changed(sessionID)))));

  /** Arms the session's next ping before the cache of the turn that ended with `reply` expires, unless something rules it out. */
  const arm = Effect.fnUntraced(function* (sessionID: string, info: SessionInfo, reply: Message | undefined) {
    const start = windows.get(sessionID);

    if (info.parentID !== undefined || isOff(sessionID, info) || start === undefined || stopped.has(sessionID) || !reply?.model || !reply.time || info.reverting) {
      return;
    }
    const model = `${reply.model.providerID}/${reply.model.id}`;

    // The owner switched models during the turn: a ping would run on the new one.
    if (info.model && `${info.model.providerID}/${info.model.id}` !== model) {
      return;
    }
    const current = yield* timing(model);

    if (current === undefined) {
      return;
    }
    const now = yield* Clock.currentTimeMillis;
    // The cache lives from when the last request was sent, not from the turn's end.
    const lastRequest = DateTime.toEpochMillis(reply.time.created);
    const at = lastRequest + current.interval;

    // A ping that would land after the window isn't sent.
    if (at > start + current.window) {
      return yield* stop(sessionID, "window");
    }
    if (at < now) {
      return yield* log({ type: "expired", sessionID, interval: current.interval });
    }
    // Checked again after the reads above: the owner may have turned warming off, or a turn started, meanwhile.
    if (isOff(sessionID, info) || running.has(sessionID) || pinging.has(sessionID)) {
      return;
    }
    warming.add(sessionID);
    scheduled.set(sessionID, { at, timing: current, windowEndsAt: start + current.window });
    yield* FiberMap.run(timers, sessionID, Effect.sleep(at - now).pipe(
      Effect.andThen(Effect.sync(() => scheduled.delete(sessionID))),
      Effect.andThen(Effect.forkIn(ping(sessionID, model, at + margin, lastRequest), scope)),
      Effect.asVoid,
    ));
    yield* log({ type: "arm", sessionID, model, delay: at - now, interval: current.interval });
  });

  const idle = Effect.fnUntraced(function* (sessionID: string) {
    running.delete(sessionID);
    const wasPing = pinging.delete(sessionID);
    const joinedPing = joined.delete(sessionID);
    const promptedAt = prompted.get(sessionID);
    const start = windows.get(sessionID);
    // A session whose owner hasn't prompted since the plugin loaded isn't warmed.
    if (!wasPing && (start === undefined || stopped.has(sessionID))) {
      return;
    }
    const info = yield* sessions.info(sessionID);

    if (info.parentID !== undefined) {
      return;
    }
    const messages = yield* sessions.messages(sessionID);

    if (wasPing || joinedPing) {
      yield* spend(sessionID, pingReplies(messages));
    }
    const first = promptedAt === undefined ? undefined : firstRequest(messages);

    // A turn that ended before the prompt's first request leaves the gap to the next turn's end.
    if (promptedAt !== undefined && first !== undefined) {
      prompted.delete(sessionID);
      yield* settleByPrompt(sessionID, info, promptedAt, first);
    }
    // A prompt from a plugin or automation runs the prompt hook but leaves the session archived.
    if (info.archived) {
      return yield* stop(sessionID, "archived");
    }
    const { trigger, reply } = lastTurn(messages);

    // Only a turn the ping started, and that nothing joined, shows whether the ping read the cache.
    if (wasPing && isPing(trigger)) {
      yield* log({ type: "pinged", sessionID, tokens: reply?.tokens });
      if (reply?.tokens && reply.tokens.cache.write > reply.tokens.cache.read) {
        return yield* stop(sessionID, "miss");
      }
    }
    yield* arm(sessionID, info, reply);
  }, (effect, sessionID) => effect.pipe(
    Effect.catchCause(cause => Effect.logWarning(`warming: cannot arm ${sessionID}`, cause)),
    Effect.ensuring(Effect.suspend(() => changed(sessionID))),
  ));

  const timingNow = Effect.fnUntraced(function* (model: SessionInfo["model"]) {
    const settings = yield* options.settings;

    if (Option.isNone(settings)) {
      return { models: [], fallback: undefined, current: undefined };
    }
    const current = model ? timingFor(settings.value, `${model.providerID}/${model.id}`) : undefined;

    return { models: Object.keys(settings.value.models), fallback: current ?? timingOf(parseDuration(settings.value.cacheTTL), parseDuration(settings.value.window)), current };
  });

  /** A turn starts: a pending ping never lands in it. */
  const started = Effect.fnUntraced(function* (sessionID: string) {
    const was = running.has(sessionID);

    running.add(sessionID);
    if (!(yield* cancel(sessionID)) && !was) {
      yield* changed(sessionID);
    }
  });

  return {
    idle,
    /** The owner's prompt: the window restarts, and a stopped session starts again. */
    prompt: Effect.fnUntraced(function* (sessionID: string) {
      const now = yield* Clock.currentTimeMillis;

      windows.set(sessionID, now);
      stopped.delete(sessionID);
      if (pinging.delete(sessionID)) {
        joined.add(sessionID);
      }
      if (!prompted.has(sessionID)) {
        prompted.set(sessionID, now);
      }
      // Its execution, when one starts, marks the turn running.
      if (!(yield* cancel(sessionID))) {
        yield* changed(sessionID);
      }
    }),
    /** An execution or model request starting. */
    started,
    /** The model changing or a revert being staged: a pending ping never runs on another model or waits in a queue behind the revert. The status's timing may change with the model. */
    cancel: (sessionID: string) => cancel(sessionID).pipe(Effect.andThen(pending => pending ? Effect.void : changed(sessionID))),
    /** An execution that succeeded. One without an idle hook after it, such as a manual compaction, ends its turn here. */
    succeeded: (sessionID: string) => Effect.suspend(() => running.delete(sessionID) ? changed(sessionID) : Effect.void),
    /** Settings were applied again: whether each session is covered, and its timing, may differ. */
    settingsChanged: announceAll,
    /** An execution that failed or was interrupted, perhaps after its idle armed a ping: no idle follows. */
    ended: (sessionID: string) => cancel(sessionID).pipe(Effect.andThen(Effect.suspend(() => {
      pinging.delete(sessionID);
      joined.delete(sessionID);

      return running.delete(sessionID) ? changed(sessionID) : Effect.void;
    }))),
    /**
     * The owner's switch for one session, kept in its metadata. Off cancels the pending ping and nothing arms while it
     * holds; on arms when the session is idle and its last request's cache hasn't expired.
     */
    set: Effect.fnUntraced(function* (sessionID: string, on: boolean) {
      switches.set(sessionID, !on);
      yield* record(sessionID, ledger => ({ ...ledger, off: !on }));
      const cancelled = on ? false : yield* cancel(sessionID);

      if (!on) {
        warming.delete(sessionID);
        // After the owner's prompt, their turn's end settles the gap.
        if (!prompted.has(sessionID)) {
          yield* settleByStop(sessionID);
        }
      }
      yield* log({ type: "set", sessionID, on, cancelled });
      if (on && !running.has(sessionID) && !pinging.has(sessionID)) {
        yield* Effect.gen(function* () {
          const info = yield* sessions.info(sessionID);

          yield* arm(sessionID, info, lastTurn(yield* sessions.messages(sessionID)).reply);
        }).pipe(Effect.catchCause(cause => Effect.logWarning(`warming: cannot arm ${sessionID}`, cause)));
      }
      yield* changed(sessionID);
    }),
    /** What the session's button shows. */
    /** What the session's button shows; `composer` is the model the composer would send, for a session that has none yet. */
    status: Effect.fnUntraced(function* (sessionID: string, composer?: ModelRef): Effect.fn.Return<WarmingStatus, unknown> {
      watched.add(sessionID);
      const info = yield* sessions.info(sessionID);
      const { models, fallback, current } = yield* timingNow(info.model ?? composer);
      const today = totalsOf(yield* storage.get(dayKey(yield* Clock.currentTimeMillis)));
      const { pings, spent, net } = info.ledger;
      const start = windows.get(sessionID);
      const pending = scheduled.get(sessionID);
      const reason = stopped.get(sessionID);
      const windowEndsAt = start !== undefined && current !== undefined ? start + current.window : undefined;
      const common = { models, cacheTTL: fallback?.cacheTTL ?? 0, interval: fallback?.interval ?? 0, session: { pings, spent, net }, today };
      const base = windowEndsAt === undefined ? common : { ...common, windowEndsAt };

      if (info.parentID !== undefined) {
        return { ...base, state: "idle", subagent: true };
      }
      if (isOff(sessionID, info)) {
        return { ...base, state: "off" };
      }
      if (running.has(sessionID) || pinging.has(sessionID)) {
        return { ...base, state: "running" };
      }
      if (pending) {
        return { ...base, state: "scheduled", cacheTTL: pending.timing.cacheTTL, interval: pending.timing.interval, nextPingAt: pending.at, windowEndsAt: pending.windowEndsAt };
      }
      if (reason !== undefined && reason !== "deleted") {
        return { ...base, state: "paused", pausedBecause: reason };
      }

      return { ...base, state: "idle" };
    }),
    /** Unarchiving doesn't restart warming; the owner's next prompt does. */
    archived: (sessionID: string) => stop(sessionID, "archived"),
    deleted: Effect.fnUntraced(function* (sessionID: string) {
      running.delete(sessionID);
      switches.delete(sessionID);
      prompted.delete(sessionID);
      joined.delete(sessionID);
      watched.delete(sessionID);
      yield* stop(sessionID, "deleted");
      windows.delete(sessionID);
      stopped.delete(sessionID);
    }),
  };
});

export class Warming extends Context.Service<Warming, Effect.Success<ReturnType<typeof makeWarming>>>()("office/warming/Warming") {
  static readonly layer = (options: WarmingOptions) => Layer.effect(Warming, makeWarming(options));
}
