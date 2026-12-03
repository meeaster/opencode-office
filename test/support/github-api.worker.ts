// The end-to-end fixture's GitHub API, in a thread of its own: tests wait on a spawned office with
// Bun.spawnSync, which blocks their own thread. It answers the paths it is given, and 404 elsewhere:
// a string as the file's bytes (a release download), anything else as JSON.
import type { Schema } from "effect";

declare const self: Worker;

self.onmessage = (event: MessageEvent<Record<string, Schema.Json>>) => {
  const answers = event.data;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: request => {
      const path = new URL(request.url).pathname;

      if (!(path in answers)) {
        return new Response("Not Found", { status: 404 });
      }
      const answer = answers[path];

      return typeof answer === "string" ? new Response(answer) : Response.json(answer);
    },
  });

  postMessage(server.url.origin);
};
