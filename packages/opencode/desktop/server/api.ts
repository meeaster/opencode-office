import type { PackageServices } from "@office/core/sdk";
import { Clock, Effect, Result, Schema, Stream } from "effect";
import { ChildProcess } from "effect/process";
import { Active, Automations, Info, schedules, Session, session, stamp } from "./model.ts";

export type Get = (path: string, signal: AbortSignal) => Promise<Response>;
type Unit = { state: string; startup?: string; pid?: number };
export const unitState = Effect.fnUntraced(function* (unit: string) {
  const child = yield* ChildProcess.make("systemctl", ["--user", "show", unit, "--property=ActiveState,MainPID,UnitFileState,LoadState"], {
    stdin: "ignore", stdout: "pipe", stderr: "ignore",
  });
  const text = yield* Stream.mkString(Stream.decodeText(child.stdout));
  const fields = new URLSearchParams(text.trim().replaceAll("\n", "&"));
  if (fields.get("LoadState") === "not-found") {
    return { state: "not installed" };
  }
  if ((yield* child.exitCode) !== 0) {
    return { state: "unknown" };
  }
  const pid = Number(fields.get("MainPID"));
  return {
    state: fields.get("ActiveState") || "unknown", startup: fields.get("UnitFileState") || undefined,
    pid: Number.isSafeInteger(pid) && pid > 1 ? pid : undefined,
  };
}, Effect.scoped, Effect.timeout(1500), Effect.orElseSucceed((): Unit => ({ state: "unknown" })));

async function body(response: Response, limit: number) {
  const reader = response.body?.getReader();
  if (!reader) {
    return undefined;
  }
  const decoder = new TextDecoder();
  let text = "";
  for (;;) {
    const chunk: { done: true } | { done: false; value: Uint8Array } = await reader.read();
    if (chunk.done) {
      return text + decoder.decode();
    }
    limit -= chunk.value.length;
    if (limit < 0) {
      await reader.cancel();
      return undefined;
    }
    text += decoder.decode(chunk.value, { stream: true });
  }
}

function read<S extends Schema.ConstraintDecoder<unknown>>(get: Get, path: string, schema: S, limit = 512_000) {
  return Effect.tryPromise({
    try: async (signal): Promise<{ value: S["Type"] } | { error: string }> => {
      const response = await get(path, signal);
      if (response.status !== 200) {
        await response.body?.cancel();
        return { error: response.status === 404 ? "Unsupported (404)" : response.status === 403 ? "Access denied (403)" : response.status === 401 ? "Authentication rejected (401)" : `HTTP ${response.status}` };
      }
      const text = await body(response, limit);
      if (text === undefined) {
        return { error: "Missing or oversized response" };
      }
      const parsed = Schema.decodeUnknownResult(Schema.fromJsonString(schema))(text);
      return Result.isSuccess(parsed) ? { value: parsed.success } : { error: "Invalid response" };
    },
    catch: () => "Unreachable",
  }).pipe(Effect.timeout(1500), Effect.catch(error => Effect.succeed({ error: typeof error === "string" ? error : "Timed out" })));
}

const activity = Effect.fnUntraced(function* (root: string, get: Get) {
  const active = yield* read(get, "/api/session/active", Schema.Struct({ data: Active }));
  if (!("value" in active)) {
    return active;
  }
  const ids = Object.keys(active.value.data).sort();
  if (ids.length > 512) {
    return { error: `${ids.length} active sessions exceed the 512-row display limit` };
  }
  const details = yield* Effect.forEach(ids.slice(0, 8), id => read(get, `/api/session/${id}`, Schema.Struct({ data: Session })).pipe(
    Effect.map(result => "value" in result && result.value.data.id === id ? session(root, result.value.data) : { id }),
  ), { concurrency: 4 }).pipe(Effect.timeout(1200), Effect.orElseSucceed(() => []));
  return { rows: ids.map((id, i) => details[i] ?? { id }) };
});

const timers = Effect.fnUntraced(function* (root: string, get: Get) {
  const result = yield* read(get, "/api/experimental/automation", Schema.Struct({ data: Automations }), 8_000_000);
  if (!("value" in result)) {
    return result;
  }
  if (result.value.data.length > 1024) {
    return { error: `${result.value.data.length} visible automations exceed the 1,024-row display limit` };
  }
  const rows = schedules(root, result.value.data);
  if (new Set(rows.map(item => item.id)).size !== rows.length) {
    return { error: "Duplicate automation IDs" };
  }
  return { rows };
});

export type Local = { address: string; get?: Get; pid?: number };
export const snapshot = Effect.fnUntraced(function* (
  office: { name: string; dir: string }, local: Local | undefined | null, full: boolean,
  observe: (unit: string) => Effect.Effect<Unit, never, PackageServices> = unitState,
) {
  const unit = `office-${office.name}-opencode.service`;
  const now = yield* Clock.currentTimeMillis;
  const base = { office: office.name, unit, now, checked: stamp(now), address: local?.address };
  if (!local) {
    return { ...base, state: local === null ? "configuration" : "unconfigured" };
  }
  const service = yield* observe(unit);
  const { get } = local;
  if (!get || service.state !== "active" || !service.pid || service.pid !== local.pid) {
    const state = service.state !== "active" ? service.state : !service.pid ? "unknown" : !get ? "unverified" : "registration";
    return { ...base, service, state, api: { error: !get ? "No matching registration" : "Not queried", registered: local.pid } };
  }
  const info = yield* read(get, "/api/info", Info, 16_384);
  if (!("value" in info) || service.pid !== info.value.pid) {
    return { ...base, service, state: "value" in info ? "mismatch" : "unverified", api: "value" in info ? info.value : info };
  }
  const [sessions, automations] = yield* Effect.all([activity(office.dir, get), full ? timers(office.dir, get) : Effect.succeed(undefined)], { concurrency: 2 });
  const [after, listener] = yield* Effect.all([observe(unit), read(get, "/api/info", Info, 16_384)], { concurrency: 2 });
  if (after.state !== "active" || service.pid !== after.pid || !("value" in listener) || listener.value.pid !== service.pid) {
    const changed = after.pid !== undefined && service.pid !== after.pid || "value" in listener && listener.value.pid !== service.pid;
    return { ...base, state: changed ? "changed" : "recheck", service: after, api: "value" in listener ? listener.value : listener };
  }
  return { ...base, service, api: info.value, state: "verified", sessions, automations };
});
