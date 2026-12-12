// Ready means the unit's main process holds the only loopback listener on the bridge port and
// answers a local authenticated request: an MCP initialize on each enabled client route, or, with
// both routes off, the authenticated readiness check. Neither reaches ChatGPT or lists connectors.
//
// A definition gets only `effect` and `effect/process` from the executable, so the probe's requests
// are `fetch` and its /proc reads Node's, each inside a named Effect.
import { readdirSync, readFileSync, readlinkSync } from "node:fs";
import { Effect, Redacted, Schema } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import type { UnitFacts, UserUnitOptions } from "@office/core/systemd/handles";

export const startScript = "services/start-bridge.sh";

export const bundle = "bridge/dist/main.js";

export type Key = "CHATGPT_APPS_BRIDGE_KEY" | "CHATGPT_APPS_OPENCODE_KEY";

/** How readiness reads one of the package's keys; tests give their own. */
export type KeyReader<R = never> = (facts: UnitFacts, name: Key) => Effect.Effect<Redacted.Redacted<string>, ProbeError, R>;

export type Routes = { readonly executor: boolean; readonly direct: boolean };

export class ProbeError extends Schema.TaggedError<ProbeError>()("ProbeError", { message: Schema.String }) {}

const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);

/** One of the package's keys, from standard output of the office launcher, never echoed. */
export const officeKey = Effect.fn("chatgptApps.officeKey")(function* (facts: UnitFacts, name: Key) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const command = ChildProcess.make(facts.office.launcher, ["--office", facts.office.dir, "secrets", "get", "chatgpt-apps", name], { stdin: "ignore", stderr: "ignore" });
  const key = yield* spawner.string(command).pipe(Effect.mapError(error => new ProbeError({ message: error.message })));

  return Redacted.make(key);
});

export function unitText(facts: UnitFacts): string {
  return `[Unit]\nDescription=ChatGPT connector MCP service\n\n[Service]\nType=exec\n${facts.launch(startScript)}\nUMask=0077\nRestart=on-failure\nRestartSec=5\n\n[Install]\nWantedBy=default.target\n`;
}

/** The inodes of IPv4 sockets listening on 127.0.0.1:`port`. */
const listeners = Effect.fn("chatgptApps.listeners")(function* (port: number) {
  const local = `0100007F:${port.toString(16).toUpperCase().padStart(4, "0")}`;
  const table = yield* Effect.try({ try: () => readFileSync("/proc/net/tcp", "utf8"), catch: error => new ProbeError({ message: errorMessage(error) }) });

  return table.split("\n").slice(1).flatMap(line => {
    const fields = line.trim().split(/\s+/);

    return fields[1] === local && fields[3] === "0A" ? [fields[9]] : [];
  });
});

/** Whether `pid` holds the one loopback listener on `port`. */
export const soleListener = Effect.fn("chatgptApps.soleListener")(function* (pid: number, port: number) {
  const sockets = yield* listeners(port);

  if (sockets.length !== 1) {
    return false;
  }

  return yield* Effect.try(() => readdirSync(`/proc/${pid}/fd`).some(fd => readlinkSync(`/proc/${pid}/fd/${fd}`) === `socket:[${sockets[0]}]`)).pipe(Effect.orElseSucceed(() => false));
});

/** A local request to the bridge, refusing redirects, within two seconds. */
const request = Effect.fn("chatgptApps.request")(function* (url: string, init: RequestInit) {
  return yield* Effect.tryPromise({
    try: signal => fetch(url, { ...init, signal, redirect: "error" }),
    catch: error => new ProbeError({ message: `${url}: ${errorMessage(error)}` }),
  }).pipe(Effect.timeout("2 seconds"));
});

const Initialized = Schema.Struct({ result: Schema.optionalKey(Schema.Struct({ serverInfo: Schema.optionalKey(Schema.Struct({ name: Schema.optionalKey(Schema.Unknown) })) })) });

const initialize = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "office-readiness", version: "1" } } });

/** An MCP initialize, answered by this package's server, at `path` with `key`. */
const initializes = Effect.fn("chatgptApps.initializes")(function* (port: number, path: string, key: Redacted.Redacted<string>) {
  const response = yield* request(`http://127.0.0.1:${port}${path}`, {
    method: "POST", headers: { authorization: `Bearer ${Redacted.value(key)}`, "content-type": "application/json" }, body: initialize,
  });

  if (!response.ok) {
    return false;
  }
  const text = yield* Effect.tryPromise({ try: () => response.text(), catch: error => new ProbeError({ message: errorMessage(error) }) });
  const body = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Initialized))(text);

  return body.result?.serverInfo?.name === "chatgpt-apps";
});

/** Whether the bridge in `pid` serves its enabled routes on `port`; see the module comment. */
export const bridgeReady = Effect.fn("chatgptApps.bridgeReady")(function* <R>(key: KeyReader<R>, facts: UnitFacts, pid: number, port: number, routes: Routes) {
  if (!(yield* soleListener(pid, port))) {
    return false;
  }
  const direct = yield* key(facts, "CHATGPT_APPS_OPENCODE_KEY");

  if (routes.executor && !(yield* initializes(port, "/mcp", yield* key(facts, "CHATGPT_APPS_BRIDGE_KEY")))) {
    return false;
  }

  if (routes.direct && !(yield* initializes(port, "/mcp/office-readiness", direct))) {
    return false;
  }

  if (routes.executor || routes.direct) {
    return yield* soleListener(pid, port);
  }
  const response = yield* request(`http://127.0.0.1:${port}/ready`, { headers: { authorization: `Bearer ${Redacted.value(direct)}` } });

  return response.status === 204 && (yield* soleListener(pid, port));
});

/**
 * The bridge unit for the applied port and routes. systemd's probe is a Promise, run at office up:
 * `key` carries the services it needs, and a probe that fails says the unit isn't ready.
 */
export function bridgeUnit(port: number, routes: Routes, key: KeyReader): UserUnitOptions {
  return {
    id: "bridge",
    render: unitText,
    restartWhenChanged: [startScript, bundle],
    ready: ({ pid, facts }) => Effect.runPromise(bridgeReady(key, facts, pid, port, routes)),
  };
}
