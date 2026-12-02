import { Clock, Effect, FiberMap, Option } from "effect";
import { parseDuration } from "../duration.ts";

export interface Settings {
  readonly interval: string;
  readonly window: string;
  readonly models: { readonly [model: string]: { readonly interval?: string; readonly window?: string } };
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
}

/** What warming reads of a session: its parent, the model selected for its next turn, whether a revert is staged and whether it is archived. */
export interface SessionInfo {
  readonly parentID?: string;
  readonly model?: { readonly providerID: string; readonly id: string };
  readonly reverting: boolean;
  readonly archived?: boolean;
}

/** The session calls warming makes. */
export interface Sessions {
  readonly info: (sessionID: string) => Effect.Effect<SessionInfo, unknown>;
  readonly messages: (sessionID: string) => Effect.Effect<ReadonlyArray<Message>, unknown>;
  readonly ping: (sessionID: string) => Effect.Effect<void, unknown>;
}

export type StopReason = "window" | "miss" | "deleted" | "archived";

export type WarmingEvent =
  | { readonly type: "arm"; readonly sessionID: string; readonly model: string; readonly interval: number }
  | { readonly type: "ping"; readonly sessionID: string }
  | { readonly type: "pinged"; readonly sessionID: string; readonly tokens?: Tokens }
  | { readonly type: "ping-failed"; readonly sessionID: string; readonly error: unknown }
  | { readonly type: "stop"; readonly sessionID: string; readonly reason: StopReason };

export const pingText = `<warming>Cache keep-alive. Reply "ok" and use no tools.</warming>`;

export interface Timing {
  readonly interval: number;
  readonly window: number;
}

/** The interval and window for `model` (`provider/model`) in milliseconds, or undefined when it isn't listed. */
export function timingFor(settings: Settings, model: string): Timing | undefined {
  if (!Object.hasOwn(settings.models, model)) return undefined;
  const own = settings.models[model];
  const interval = parseDuration(own.interval ?? settings.interval);
  const window = parseDuration(own.window ?? settings.window);

  return interval === undefined || window === undefined ? undefined : { interval, window };
}

/** The session's last turn: the message that started it and the assistant reply it ended with. */
function lastTurn(messages: ReadonlyArray<Message>): { trigger?: Message; reply?: Message } {
  const reply = messages.at(-1);

  if (reply?.type !== "assistant") return {};
  const trigger = messages.findLast(message => message.type !== "assistant");

  return { trigger, reply };
}

const isPing = (message: Message | undefined) => message?.type === "synthetic" && message.metadata?.warming === true;

/**
 * Per-session keep-alive timers. The plugin feeds it OpenCode's hooks and events; it reads time
 * from Effect's Clock, so tests drive it with TestClock.
 */
export const makeWarming = Effect.fn("warming.make")(function* (options: {
  readonly sessions: Sessions;
  readonly settings: Effect.Effect<Option.Option<Settings>>;
  readonly log: (event: WarmingEvent) => Effect.Effect<void>;
}) {
  const { sessions, log } = options;
  const scope = yield* Effect.scope;
  const timers = yield* FiberMap.make<string>();
  // When the owner last prompted each session: the window runs from there.
  const windows = new Map<string, number>();
  const stopped = new Set<string>();
  const warming = new Set<string>();
  // Sessions whose running turn is a ping; the owner's prompt joining it makes it theirs.
  const pinging = new Set<string>();

  const cancel = (sessionID: string) => FiberMap.remove(timers, sessionID);

  const stop = Effect.fnUntraced(function* (sessionID: string, reason: StopReason) {
    yield* cancel(sessionID);
    stopped.add(sessionID);
    pinging.delete(sessionID);
    if (warming.delete(sessionID) || reason === "window") yield* log({ type: "stop", sessionID, reason });
  });

  /** The session's timing now, or undefined when its model is no longer listed or settings aren't applied. */
  const timing = (model: string) => Effect.map(options.settings, settings => Option.isSome(settings) ? timingFor(settings.value, model) : undefined);

  const ping = (sessionID: string, model: string) => Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const current = yield* timing(model);
    const start = windows.get(sessionID);

    // Settings may have changed, or the computer slept, since the timer was armed.
    if (current === undefined || start === undefined) return;
    if (now > start + current.window) return yield* stop(sessionID, "window");
    pinging.add(sessionID);
    yield* log({ type: "ping", sessionID });
    yield* sessions.ping(sessionID);
  }).pipe(Effect.catchCause(cause => Effect.sync(() => pinging.delete(sessionID)).pipe(Effect.andThen(log({ type: "ping-failed", sessionID, error: cause })))));

  const idle = Effect.fnUntraced(function* (sessionID: string) {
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
    if (start === undefined || stopped.has(sessionID) || !reply?.model || info.reverting) return;
    const model = `${reply.model.providerID}/${reply.model.id}`;

    // The owner switched models during the turn: a ping would run on the new one.
    if (info.model && `${info.model.providerID}/${info.model.id}` !== model) return;
    const current = yield* timing(model);

    if (current === undefined) return;
    const now = yield* Clock.currentTimeMillis;

    // A ping that would land after the window isn't sent.
    if (now + current.interval > start + current.window) return yield* stop(sessionID, "window");
    warming.add(sessionID);
    yield* FiberMap.run(timers, sessionID, Effect.sleep(current.interval).pipe(Effect.andThen(Effect.forkIn(ping(sessionID, model), scope)), Effect.asVoid));
    yield* log({ type: "arm", sessionID, model, interval: current.interval });
  }, (effect, sessionID) => effect.pipe(Effect.catchCause(cause => Effect.logWarning(`warming: cannot arm ${sessionID}`, cause))));

  return {
    idle,
    /** The owner's prompt: the window restarts, and a stopped session starts again. */
    prompt: Effect.fnUntraced(function* (sessionID: string) {
      yield* cancel(sessionID);
      windows.set(sessionID, yield* Clock.currentTimeMillis);
      stopped.delete(sessionID);
      pinging.delete(sessionID);
    }),
    /** Any execution or model request starting, the model changing or a revert being staged: a pending ping never lands in a busy turn, on another model or in a queue behind the revert. */
    started: cancel,
    /** An execution that failed or was interrupted, perhaps after its idle armed a ping: no idle follows. */
    ended: (sessionID: string) => cancel(sessionID).pipe(Effect.andThen(Effect.sync(() => { pinging.delete(sessionID); }))),
    /** Unarchiving doesn't restart warming; the owner's next prompt does. */
    archived: (sessionID: string) => stop(sessionID, "archived"),
    deleted: Effect.fnUntraced(function* (sessionID: string) {
      yield* stop(sessionID, "deleted");
      windows.delete(sessionID);
      stopped.delete(sessionID);
    }),
  };
});
