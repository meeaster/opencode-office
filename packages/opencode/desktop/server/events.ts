import { Effect, Option, Queue, Schema } from "effect";
import type { Get } from "./api.ts";

const types = [
  "session.status", "session.execution.started", "session.execution.succeeded",
  "session.execution.failed", "session.execution.interrupted", "experimental.job.updated", "session.renamed",
  "session.shell.started", "session.shell.ended",
] as const;
const path = "/api/event?" + types.map(type => `types=${type}`).join("&");
const activity = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ type: Schema.Literals(types) })));

export const watch = (requests: Queue.Queue<Get>, invalidate: (key?: string) => void) => Effect.forever(Effect.gen(function* () {
  const get = yield* Queue.take(requests);
  let connected = false;
  yield* Effect.tryPromise({
    try: async signal => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 2000);
      const response = await get(path, AbortSignal.any([signal, controller.signal])).finally(() => clearTimeout(timer));
      if (!response.ok || !response.body || !response.headers.get("content-type")?.startsWith("text/event-stream")) {
        await response.body?.cancel();
        return;
      }
      connected = true;
      invalidate();
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let pending = "";
      let deadline = setTimeout(() => controller.abort(), 45_000);
      try {
        while (!signal.aborted) {
          const chunk: { done: true } | { done: false; value: Uint8Array } = await reader.read();
          if (chunk.done) {
            return;
          }
          clearTimeout(deadline);
          deadline = setTimeout(() => controller.abort(), 45_000);
          pending += decoder.decode(chunk.value, { stream: true });
          const lines = pending.split("\n");
          pending = lines.pop() ?? "";
          if (pending.length > 65_536 || lines.some(line => line.length > 65_536)) {
            return;
          }
          if (lines.some(line => line.startsWith("data:") && Option.isSome(activity(line.slice(5))))) {
            invalidate("activity");
          }
        }
      } finally {
        clearTimeout(deadline);
        await reader.cancel();
      }
    },
    catch: () => new Error("OpenCode events unavailable"),
  }).pipe(Effect.ignore);
  if (connected) {
    yield* Queue.clear(requests);
    invalidate();
    yield* Effect.sleep("3 seconds");
    // A restart can leave the immediate snapshot without a verified registration.
    if ((yield* Queue.size(requests)) === 0) {
      invalidate();
    }
  }
}));
