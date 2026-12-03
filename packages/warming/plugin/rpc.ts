// The RPC the session header's warming button reads. The plugin registers it on the server; the panel imports this
// file too, so it imports nothing: its schemas are minimal Standard Schemas (standardschema.dev), which OpenCode accepts
// as they are.
type Schema<Value> = {
  readonly "~standard": {
    readonly version: 1;
    readonly vendor: "office-warming";
    readonly validate: (value: unknown) => { readonly value: Value } | { readonly issues: ReadonlyArray<{ readonly message: string }> };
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

const isObject = (value: unknown): value is object => typeof value === "object" && value !== null;

const isSession = (value: unknown): value is { readonly sessionID: string } => isObject(value) && "sessionID" in value && typeof value.sessionID === "string";

const isModel = (value: unknown): value is ModelRef => isObject(value) && "providerID" in value && typeof value.providerID === "string" && "id" in value && typeof value.id === "string";

const isStatus = (value: unknown): value is { readonly sessionID: string; readonly model?: ModelRef } => isSession(value) && (!("model" in value) || value.model === undefined || isModel(value.model));

const isSet = (value: unknown): value is { readonly sessionID: string; readonly on: boolean } => isSession(value) && "on" in value && typeof value.on === "boolean";

/** Outputs pass through unchecked: the plugin builds them. */
const output = <Value>() => schema((_value: unknown): _value is Value => true, "the plugin's answer");

/**
 * Warming in one session: `off` when the owner turned it off there, `running` while a turn runs, `scheduled` with a
 * ping pending, `paused` after a stop until the owner's next prompt, `idle` otherwise (on, nothing pending).
 */
/** A model as provider and model ID. */
export interface ModelRef {
  readonly providerID: string;
  readonly id: string;
}

/** Pings sent, what they cost and what they saved less that cost, in USD. */
export interface Spend {
  readonly pings: number;
  readonly spent: number;
  /** The rebuilds avoided less the pings' cost, over the idle gaps settled so far. */
  readonly net: number;
}

const cents = (amount: number) => (Math.abs(amount) < 0.01 ? "<$0.01" : "$" + Math.abs(amount).toFixed(2));

/** An amount of USD as the tooltip shows it: `$0.38`, and under a cent `<$0.01`; signed, `+$1.52` or `−$0.20`. */
export function formatMoney(amount: number, signed = false): string {
  if (!signed || amount === 0) {
    return amount === 0 ? "$0.00" : cents(amount);
  }

  return `${amount > 0 ? "+" : "−"}${cents(amount)}`;
}

export type WarmingState = "scheduled" | "running" | "paused" | "off" | "idle";

export interface WarmingStatus {
  readonly state: WarmingState;
  /** The models warming covers, as provider/model. */
  readonly models: ReadonlyArray<string>;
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
  /** This session's pings, spend and net. */
  readonly session: Spend;
  /** Today's, across sessions, by local date; a gap's net counts on the day it was settled. */
  readonly today: Spend;
}

export const WarmingRpc = {
  id: "office.warming",
  methods: {
    /** Warming's state in the session; `model` is the composer's, which times a session that has no model yet. */
    status: { input: schema(isStatus, "{ sessionID: string, model?: { providerID: string, id: string } }"), output: output<WarmingStatus>() },
    /** Turns warming on or off for the session, and answers its status. */
    set: { input: schema(isSet, "{ sessionID: string, on: boolean }"), output: output<WarmingStatus>() },
  },
  events: {
    /** The session's status may have changed; read it again. */
    changed: { schema: { type: "object", properties: { sessionID: { type: "string" } }, required: ["sessionID"] } },
  },
} as const;
