// The host service's bridge: one loopback HTTP server for both client routes. A Bun bundle of
// `effect` with no Effect platform layer, so it serves with Bun.serve, held in a Scope.
import { Effect, Layer, Redacted } from "effect";
import { Mac } from "effect/crypto";
import { FetchHttpClient } from "effect/http";
import { ChatGPT, layer, serveMcp, slug } from "./apps.ts";
import type { Apps } from "./apps.ts";
import { readSelection } from "../plugin/settings.ts";
import { credential } from "../plugin/credential.ts";

const encoder = new TextEncoder();

const discoveryFailed = () => new Response("ChatGPT discovery failed; check the host Codex login.", { status: 502 });

/**
 * Serves the bridge from the applied settings snapshot at `settingsPath`, reading its selection
 * from disk on each request, until the scope closes.
 */
export const serveBridge = Effect.fn("chatgptApps.serveBridge")(function* (apps: Apps, settingsPath: string, executorKey: Redacted.Redacted<string>, directKey: Redacted.Redacted<string>, port: number) {
  const executorAuth = encoder.encode(`Bearer ${Redacted.value(executorKey)}`);
  const directAuth = encoder.encode(`Bearer ${Redacted.value(directKey)}`);
  const run = Effect.runPromiseWith(yield* Effect.context<never>());

  const handle = (request: Request) => Effect.gen(function* () {
    const path = new URL(request.url).pathname;
    const executor = path === "/mcp";
    const catalog = path === "/connectors";
    const route = /^\/mcp\/([^/]+)$/.exec(path);
    const ready = path === "/ready";

    if (!executor && !catalog && !route && !ready) {
      return new Response(null, { status: 404 });
    }

    if (request.headers.has("origin")) {
      return new Response(null, { status: 403 });
    }
    const expected = executor ? executorAuth : directAuth;
    const authorization = encoder.encode(request.headers.get("authorization") ?? "");

    if (authorization.length !== expected.length || !Mac.timingSafeEqual(authorization, expected)) {
      return new Response(null, { status: 401 });
    }
    const settings = yield* readSelection({ snapshot: settingsPath });

    if (settings.port !== port) {
      return new Response(null, { status: 404 });
    }

    // The unit's readiness check with both client routes off: local, authenticated, no discovery.
    if (ready) {
      return new Response(null, { status: request.method === "GET" ? 204 : 405 });
    }

    if (catalog) {
      if (request.method !== "GET") {
        return new Response(null, { status: 405 });
      }

      return Response.json(yield* apps.connectors);
    }

    if (executor ? !settings.executor : !settings.direct) {
      return new Response(null, { status: 404 });
    }

    return yield* serveMcp(apps, request, ({ _meta }) => {
      const selected = settings.includes({ id: _meta.connector_id, name: _meta.connector_name, slug: slug(_meta.connector_name) });

      if (executor) {
        return selected;
      }

      return encodeURIComponent(_meta.connector_id) === route?.[1] && (selected || settings.showUnselected);
    });
  }).pipe(Effect.catch(() => Effect.succeed(discoveryFailed())));

  return yield* Effect.acquireRelease(
    Effect.sync(() => Bun.serve({ hostname: "127.0.0.1", port, idleTimeout: 120, fetch: request => run(handle(request)), error: discoveryFailed })),
    server => Effect.promise(() => server.stop(true)),
  );
});

const main = Effect.gen(function* () {
  const directory = process.cwd();
  const settingsPath = process.env.OFFICE_APPLIED_SETTINGS;

  if (settingsPath === undefined) {
    return yield* Effect.fail(new Error("OFFICE_APPLIED_SETTINGS is not set"));
  }
  const settings = yield* readSelection({ snapshot: settingsPath });
  const apps = yield* ChatGPT;

  yield* serveBridge(apps, settingsPath, yield* credential(directory, "CHATGPT_APPS_BRIDGE_KEY"), yield* credential(directory, "CHATGPT_APPS_OPENCODE_KEY"), settings.port);

  return yield* Effect.never;
});

// A failure to start rejects, which Bun reports before it exits with status 1, as it did for a throw.
if (import.meta.main) {
  await Effect.runPromise(main.pipe(Effect.scoped, Effect.provide(Layer.provide(layer, FetchHttpClient.layer))));
}
