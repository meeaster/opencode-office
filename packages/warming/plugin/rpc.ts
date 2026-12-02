// The RPC the session header's warming button reads. The plugin registers it on the server; the panel imports this
// file too, so it imports nothing: its schemas are minimal Standard Schemas (standardschema.dev), which OpenCode accepts
// as they are.
type Schema<Value> = {
  readonly "~standard": {
    readonly version: 1;
    readonly vendor: "office-warming";
    readonly validate: (value: unknown) => { readonly value: Value } | { readonly issues: readonly { readonly message: string }[] };
    readonly types?: { readonly input: Value; readonly output: Value };
  };
};

function schema<Value>(accepts: (value: unknown) => value is Value, expected: string): Schema<Value> {
  return {
    "~standard": {
      version: 1,
      vendor: "office-warming",
      validate: value => (accepts(value) ? { value } : { issues: [{ message: `expected ${expected}` }] }),
    },
  };
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

const isSession = (value: unknown): value is { readonly sessionID: string } => isObject(value) && typeof value.sessionID === "string";

const isSet = (value: unknown): value is { readonly sessionID: string; readonly on: boolean } => isSession(value) && typeof (value as Record<string, unknown>).on === "boolean";

/** Outputs pass through unchecked: the plugin builds them. */
const output = <Value>() => schema((_value: unknown): _value is Value => true, "the plugin's answer");

/**
 * Warming in one session: `off` when the owner turned it off there, `running` while a turn runs, `scheduled` with a
 * ping pending, `paused` after a stop until the owner's next prompt, `idle` otherwise (on, nothing pending).
 */
export type WarmingState = "scheduled" | "running" | "paused" | "off" | "idle";

export interface WarmingStatus {
  readonly state: WarmingState;
  /** The models warming covers, as provider/model. */
  readonly models: readonly string[];
  /** How long the provider keeps the cache, in milliseconds, for the session's model. */
  readonly cacheTTL: number;
  /** Milliseconds from a turn's last request to its ping: 30s short of `cacheTTL`. */
  readonly interval: number;
  /** When the pending ping lands, in epoch milliseconds. */
  readonly nextPingAt?: number;
  /** When the window from the owner's last prompt ends, in epoch milliseconds. */
  readonly windowEndsAt?: number;
  readonly pausedBecause?: "window" | "miss" | "archived";
  /** A subagent's session, which warming never warms. */
  readonly subagent?: boolean;
}

export const WarmingRpc = {
  id: "office.warming",
  methods: {
    /** Warming's state in the session. */
    status: { input: schema(isSession, "{ sessionID: string }"), output: output<WarmingStatus>() },
    /** Turns warming on or off for the session, and answers its status. */
    set: { input: schema(isSet, "{ sessionID: string, on: boolean }"), output: output<WarmingStatus>() },
  },
  events: {
    /** The session's status may have changed; read it again. */
    changed: { schema: { type: "object", properties: { sessionID: { type: "string" } }, required: ["sessionID"] } },
  },
} as const;
