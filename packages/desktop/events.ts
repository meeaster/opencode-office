import { Effect } from "effect";
import type { OfficeInfo } from "@office/core/sdk";
import type { DesktopEvents } from "./handles.ts";

const encoder = new TextEncoder();
const message = (value: unknown) => encoder.encode(`data: ${JSON.stringify(value)}\n\n`);
const heartbeat = encoder.encode(": keep-alive\n\n");

export const eventHub = Effect.fn("desktop.events")(function* (office: OfficeInfo, sources: Map<string, DesktopEvents>) {
  const clients = new Set<ReadableStreamDefaultController<Uint8Array>>();
  let pulse: ReturnType<typeof setInterval> | undefined;
  const remove = (client: ReadableStreamDefaultController<Uint8Array>) => {
    clients.delete(client);
    if (!clients.size) {
      clearInterval(pulse);
      pulse = undefined;
    }
  };
  const send = (data: Uint8Array) => {
    for (const client of clients) {
      if ((client.desiredSize ?? 0) <= 0) {
        remove(client);
        client.close();
      } else {
        client.enqueue(data);
      }
    }
  };

  for (const [owner, source] of sources) {
    const keys = new Set<string>();
    let timer: ReturnType<typeof setTimeout> | undefined;

    const invalidate = (key = "") => {
      if (!clients.size || keys.has("")) {
        return;
      }
      if (!key || (keys.size >= 32 && !keys.has(key)) || key.length > 512) {
        keys.clear();
        keys.add("");
      } else {
        keys.add(key);
      }
      timer ??= setTimeout(() => {
        timer = undefined;
        send(message({ owner, keys: keys.has("") ? [] : [...keys] }));
        keys.clear();
      }, 150);
    };

    yield* Effect.addFinalizer(() => Effect.sync(() => clearTimeout(timer)));
    yield* Effect.suspend(() => source({ office, invalidate })).pipe(
      Effect.scoped,
      Effect.catchCause(cause => Effect.andThen(Effect.logError(`desktop: ${owner} events stopped`, cause), Effect.sleep("3 seconds"))),
      Effect.forever,
      Effect.forkScoped({ startImmediately: true }),
    );
  }

  yield* Effect.addFinalizer(() => Effect.sync(() => {
    clearInterval(pulse);
    for (const client of clients) {
      client.close();
    }
    clients.clear();
  }));

  return (signal: AbortSignal) => {
    let client: ReadableStreamDefaultController<Uint8Array>;
    const disconnect = () => {
      signal.removeEventListener("abort", disconnect);
      remove(client);
    };
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        client = controller;
        clients.add(client);
        signal.addEventListener("abort", disconnect, { once: true });
        pulse ??= setInterval(() => send(heartbeat), 20_000);
        client.enqueue(message({ ready: [...sources.keys()] }));
      },
      cancel: disconnect,
    }, { highWaterMark: 8 });

    return new Response(body, { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-store" } });
  };
});
