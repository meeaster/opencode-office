import { safeJson } from "./redaction.ts";
import { watchResults } from "./store.ts";
import { watch } from "node:fs";

function subscribe(
  dir: string,
  recursive: boolean,
  matches: (file: string) => boolean,
  changed: () => void,
) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const watcher = watch(dir, { recursive }, (_, file) => {
    if (file && !matches(file)) {
      return;
    }
    clearTimeout(timer);
    timer = setTimeout(changed, 80);
  });
  return () => {
    clearTimeout(timer);
    watcher.close();
  };
}

// All tabs share one set of watchers. Keep no subscriptions while the viewer is idle.
export function eventChannel(
  web: string | undefined,
  root: string,
  readVersion: () => string | undefined,
  heartbeatMs = 25_000,
) {
  type Client = ReadableStreamDefaultController<Uint8Array>;
  const clients = new Set<Client>();
  const encoder = new TextEncoder();
  const frame = (type: string, data: unknown) =>
    encoder.encode(`event: ${type}\ndata: ${safeJson(data)}\n\n`);
  const stop: Array<() => void> = [];
  function send(bytes: Uint8Array) {
    for (const client of clients) {
      if ((client.desiredSize ?? 0) <= 0) {
        client.close();
        remove(client);
      } else {
        client.enqueue(bytes);
      }
    }
  }
  function remove(client: Client) {
    clients.delete(client);
    if (!clients.size) {
      for (const cleanup of stop.splice(0)) {
        cleanup();
      }
    }
  }
  function start() {
    if (web) {
      stop.push(
        subscribe(
          web,
          false,
          (file) => file === "build.json",
          () => {
            const buildId = readVersion();
            if (buildId) {
              send(frame("version", { buildId }));
            }
          },
        ),
      );
    }
    for (const folder of ["definitions", "variants", "panels", "process-references"] as const) {
      stop.push(watchResults(root, folder, () => send(frame("evals", {}))));
    }
    for (const kind of ["runs", "jobs", "room", "questions", "audits"] as const) {
      stop.push(watchResults(root, kind, () => send(frame(kind, {}))));
    }
    const timer = setInterval(() => send(encoder.encode(": heartbeat\n\n")), heartbeatMs);
    stop.push(() => clearInterval(timer));
  }
  function connect() {
    let client: Client;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        client = controller;
        clients.add(client);
        try {
          if (clients.size === 1) {
            start();
          }
          client.enqueue(frame("version", { buildId: readVersion() ?? null }));
        } catch (error) {
          remove(client);
          throw error;
        }
      },
      cancel() {
        remove(client);
      },
    });
    return new Response(body, {
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-store",
        "X-Accel-Buffering": "no",
      },
    });
  }
  return { connect, size: () => clients.size };
}
