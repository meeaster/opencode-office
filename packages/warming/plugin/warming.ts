import { Clock, DateTime, Effect, FiberMap, Option } from "effect";
import { margin, parseDuration } from "../duration.ts";
import type { WarmingStatus } from "./rpc.ts";

export interface Settings {
  readonly cacheTTL: string;
  readonly window: string;
  readonly models: { readonly [model: string]: { readonly cacheTTL?: string; readonly window?: string } };
}


export interface Tokens {
  readonly input: number;
  readonly cache: { readonly read: number; readonly write: number };
}

/** The fields of a stored session message warming reads. */
export interface Message {
  readonly type: string;
  readonly model?: { readonly providerID: string; readonly id: string };
  readonly tokens?: Tokens;
  readonly metadata?: { readonly [key: string]: unknown };
  /** An assistant message is created when its model request starts. */
  readonly time?: { readonly created: DateTime.Utc };
}

/** What warming reads of a session: its parent, the model selected for its next turn, whether a revert is staged, whether it is archived, and whether the owner turned warming off for it. */
export interface SessionInfo {
  readonly parentID?: string;
  readonly model?: { readonly providerID: string; readonly id: string };
  readonly reverting: boolean;
  readonly archived?: boolean;
  readonly off: boolean;
}

/** The session calls warming makes. */
export interface Sessions {
  readonly info: (sessionID: string) => Effect.Effect<SessionInfo, unknown>;
  readonly messages: (sessionID: string) => Effect.Effect<ReadonlyArray<Message>, unknown>;
  readonly ping: (sessionID: string) => Effect.Effect<void, unknown>;
  /** Keeps the owner's switch in the session's metadata. */
  readonly setOff: (sessionID: string, off: boolean) => Effect.Effect<void, unknown>;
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
  if (!Object.hasOwn(settings.models, model)) return undefined;
  const own = settings.models[model];

  return timingOf(parseDuration(own.cacheTTL ?? settings.cacheTTL), parseDuration(own.window ?? settings.window));
}

/**
 * The session's last turn: the message that started it and the assistant reply it ended with. OpenCode records an
 * `idle` message once the idle hook has run, so a turn read later ends before it.
 */
function lastTurn(all: ReadonlyArray<Message>): { trigger?: Message; reply?: Message } {
  const end = all.findLastIndex(message => message.type !== "idle");
  const messages = all.slice(0, end + 1);
  const reply = messages.at(-1);

  if (reply?.type !== "assistant") return {};
  const trigger = messages.findLast(message => message.type !== "assistant" && message.type !== "idle");

  return { trigger, reply };
}

const isPing = (message: Message | undefined) => message?.type === "synthetic" && message.metadata?.warming === true;

const isRecord = (value: unknown): value is { readonly [key: string]: unknown } => typeof value === "object" && value !== null && !Array.isArray(value);

/** Whether the owner turned warming off in this session metadata. */
export const isOff = (metadata: unknown) => isRecord(metadata) && isRecord(metadata.warming) && metadata.warming.off === true;

/** The session's metadata with the owner's switch set, keeping every other key: an update replaces the whole object. */
export function withOff(metadata: unknown, off: boolean): { readonly [key: string]: unknown } {
  const base = isRecord(metadata) ? metadata : {};

  return { ...base, warming: { ...(isRecord(base.warming) ? base.warming : {}), off } };
}

/**
 * Per-session keep-alive timers. The plugin feeds it OpenCode's hooks and events; it reads time
 * from Effect's Clock, so tests drive it with TestClock.
 */
export const makeWarming = Effect.fn("warming.make")(function* (options: {
  readonly sessions: Sessions;
  readonly settings: Effect.Effect<Option.Option<Settings>>;
  readonly log: (event: WarmingEvent) => Effect.Effect<void>;
  /** The session's status may have changed: a ping armed, sent or cancelled, a turn started or ended, a stop or the owner's switch. */
  readonly changed: (sessionID: string) => Effect.Effect<void>;
}) {
  const { sessions, log, changed } = options;
  const scope = yield* Effect.scope;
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
  const isOff = (sessionID: string, info: SessionInfo) => switches.get(sessionID) ?? info.off;

  /** Cancels the session's pending ping, and says whether there was one. */
  const cancel = Effect.fnUntraced(function* (sessionID: string) {
    const pending = scheduled.delete(sessionID);

    yield* FiberMap.remove(timers, sessionID);
    if (pending) yield* changed(sessionID);

    return pending;
  });

  const stop = Effect.fnUntraced(function* (sessionID: string, reason: StopReason) {
    yield* cancel(sessionID);
    stopped.set(sessionID, reason);
    pinging.delete(sessionID);
    if (warming.delete(sessionID) || reason === "window") yield* log({ type: "stop", sessionID, reason });
    yield* changed(sessionID);
  });

  /** The session's timing now, or undefined when its model is no longer listed or settings aren't applied. */
  const timing = (model: string) => Effect.map(options.settings, settings => Option.isSome(settings) ? timingFor(settings.value, model) : undefined);

  const ping = (sessionID: string, model: string, expiresAt: number) => Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const current = yield* timing(model);
    const start = windows.get(sessionID);

    // Settings may have changed, or the computer slept, since the timer was armed.
    if (current === undefined || start === undefined) return yield* changed(sessionID);
    if (now > start + current.window) return yield* stop(sessionID, "window");
    if (now >= expiresAt) return yield* log({ type: "expired", sessionID, interval: current.interval }).pipe(Effect.andThen(changed(sessionID)));
    pinging.add(sessionID);
    yield* log({ type: "ping", sessionID });
    yield* changed(sessionID);
    yield* sessions.ping(sessionID);
  }).pipe(Effect.catchCause(cause => Effect.sync(() => pinging.delete(sessionID)).pipe(Effect.andThen(log({ type: "ping-failed", sessionID, error: cause })), Effect.andThen(changed(sessionID)))));

  /** Arms the session's next ping before the cache of the turn that ended with `reply` expires, unless something rules it out. */
  const arm = Effect.fnUntraced(function* (sessionID: string, info: SessionInfo, reply: Message | undefined) {
    const start = windows.get(sessionID);

    if (info.parentID !== undefined || isOff(sessionID, info) || start === undefined || stopped.has(sessionID) || !reply?.model || !reply.time || info.reverting) return;
    const model = `${reply.model.providerID}/${reply.model.id}`;

    // The owner switched models during the turn: a ping would run on the new one.
    if (info.model && `${info.model.providerID}/${info.model.id}` !== model) return;
    const current = yield* timing(model);

    if (current === undefined) return;
    const now = yield* Clock.currentTimeMillis;
    // The cache lives from when the last request was sent, not from the turn's end.
    const at = DateTime.toEpochMillis(reply.time.created) + current.interval;

    // A ping that would land after the window isn't sent.
    if (at > start + current.window) return yield* stop(sessionID, "window");
    if (at < now) return yield* log({ type: "expired", sessionID, interval: current.interval });
    // Checked again after the reads above: the owner may have turned warming off, or a turn started, meanwhile.
    if (isOff(sessionID, info) || running.has(sessionID) || pinging.has(sessionID)) return;
    warming.add(sessionID);
    scheduled.set(sessionID, { at, timing: current, windowEndsAt: start + current.window });
    yield* FiberMap.run(timers, sessionID, Effect.sleep(at - now).pipe(
      Effect.andThen(Effect.sync(() => scheduled.delete(sessionID))),
      Effect.andThen(Effect.forkIn(ping(sessionID, model, at + margin), scope)),
      Effect.asVoid,
    ));
    yield* log({ type: "arm", sessionID, model, delay: at - now, interval: current.interval });
  });

  const idle = Effect.fnUntraced(function* (sessionID: string) {
    running.delete(sessionID);
    const wasPing = pinging.delete(sessionID);
    const start = windows.get(sessionID);

    // A session whose owner hasn't prompted since the plugin loaded isn't warmed.
    if (!wasPing && (start === undefined || stopped.has(sessionID))) return;
    const info = yield* sessions.info(sessionID);

    if (info.parentID !== undefined) return;
    // A prompt from a plugin or automation runs the prompt hook but leaves the session archived.
    if (info.archived) return yield* stop(sessionID, "archived");
    const { trigger, reply } = lastTurn(yield* sessions.messages(sessionID));

    // Only a turn the ping started, and that nothing joined, shows whether the ping read the cache.
    if (wasPing && isPing(trigger)) {
      yield* log({ type: "pinged", sessionID, tokens: reply?.tokens });
      if (reply?.tokens && reply.tokens.cache.write > reply.tokens.cache.read) return yield* stop(sessionID, "miss");
    }
    yield* arm(sessionID, info, reply);
  }, (effect, sessionID) => effect.pipe(
    Effect.catchCause(cause => Effect.logWarning(`warming: cannot arm ${sessionID}`, cause)),
    Effect.ensuring(Effect.suspend(() => changed(sessionID))),
  ));

  const timingNow = Effect.fnUntraced(function* (model: SessionInfo["model"]) {
    const settings = yield* options.settings;

    if (Option.isNone(settings)) return { models: [], fallback: undefined, current: undefined };
    const current = model ? timingFor(settings.value, `${model.providerID}/${model.id}`) : undefined;

    return { models: Object.keys(settings.value.models), fallback: current ?? timingOf(parseDuration(settings.value.cacheTTL), parseDuration(settings.value.window)), current };
  });

  /** A turn starts: a pending ping never lands in it. */
  const started = Effect.fnUntraced(function* (sessionID: string) {
    const was = running.has(sessionID);

    running.add(sessionID);
    if (!(yield* cancel(sessionID)) && !was) yield* changed(sessionID);
  });

  return {
    idle,
    /** The owner's prompt: the window restarts, and a stopped session starts again. */
    prompt: Effect.fnUntraced(function* (sessionID: string) {
      windows.set(sessionID, yield* Clock.currentTimeMillis);
      stopped.delete(sessionID);
      pinging.delete(sessionID);
      // Its execution, when one starts, marks the turn running.
      if (!(yield* cancel(sessionID))) yield* changed(sessionID);
    }),
    /** An execution or model request starting. */
    started,
    /** The model changing or a revert being staged: a pending ping never runs on another model or waits in a queue behind the revert. The status's timing may change with the model. */
    cancel: (sessionID: string) => cancel(sessionID).pipe(Effect.andThen(pending => pending ? Effect.void : changed(sessionID))),
    /** An execution that succeeded. One without an idle hook after it, such as a manual compaction, ends its turn here. */
    succeeded: (sessionID: string) => Effect.suspend(() => running.delete(sessionID) ? changed(sessionID) : Effect.void),
    /** Settings were applied again: whether each session is covered, and its timing, may differ. */
    settingsChanged: Effect.suspend(() => Effect.forEach(new Set([...windows.keys(), ...switches.keys()]), changed, { discard: true })),
    /** An execution that failed or was interrupted, perhaps after its idle armed a ping: no idle follows. */
    ended: (sessionID: string) => cancel(sessionID).pipe(Effect.andThen(Effect.suspend(() => {
      pinging.delete(sessionID);

      return running.delete(sessionID) ? changed(sessionID) : Effect.void;
    }))),
    /**
     * The owner's switch for one session, kept in its metadata. Off cancels the pending ping and nothing arms while it
     * holds; on arms when the session is idle and its last request's cache hasn't expired.
     */
    set: Effect.fnUntraced(function* (sessionID: string, on: boolean) {
      switches.set(sessionID, !on);
      yield* sessions.setOff(sessionID, !on);
      const cancelled = on ? false : yield* cancel(sessionID);

      if (!on) warming.delete(sessionID);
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
    status: Effect.fnUntraced(function* (sessionID: string): Effect.fn.Return<WarmingStatus, unknown> {
      const info = yield* sessions.info(sessionID);
      const { models, fallback, current } = yield* timingNow(info.model);
      const start = windows.get(sessionID);
      const pending = scheduled.get(sessionID);
      const reason = stopped.get(sessionID);
      const windowEndsAt = start !== undefined && current !== undefined ? start + current.window : undefined;
      const base = { models, cacheTTL: fallback?.cacheTTL ?? 0, interval: fallback?.interval ?? 0, ...(windowEndsAt === undefined ? {} : { windowEndsAt }) };

      if (info.parentID !== undefined) return { ...base, state: "idle", subagent: true };
      if (isOff(sessionID, info)) return { ...base, state: "off" };
      if (running.has(sessionID) || pinging.has(sessionID)) return { ...base, state: "running" };
      if (pending) return { ...base, state: "scheduled", cacheTTL: pending.timing.cacheTTL, interval: pending.timing.interval, nextPingAt: pending.at, windowEndsAt: pending.windowEndsAt };
      if (reason !== undefined && reason !== "deleted") return { ...base, state: "paused", pausedBecause: reason };

      return { ...base, state: "idle" };
    }),
    /** Unarchiving doesn't restart warming; the owner's next prompt does. */
    archived: (sessionID: string) => stop(sessionID, "archived"),
    deleted: Effect.fnUntraced(function* (sessionID: string) {
      running.delete(sessionID);
      switches.delete(sessionID);
      yield* stop(sessionID, "deleted");
      windows.delete(sessionID);
      stopped.delete(sessionID);
    }),
  };
});
