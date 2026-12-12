import { Cache, Clock, Context, Effect, Exit, Layer, Option, Predicate, Ref, Schema, Semaphore, Stream } from "effect";
import { Sse } from "effect/encoding";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import type { HttpClientError, HttpClientResponse } from "effect/http";
import { codexLogin } from "./login.ts";
import type { Login, LoginError } from "./login.ts";

const endpoint = "https://chatgpt.com/backend-api/ps/mcp";
const internal = new Set(["codex-document-control", "hotline", "plugin-management", "safety-settings", "search-service"]);
export const slug = (name: string) => name.toLowerCase().replaceAll(/[^a-z0-9]+/g, "-").replaceAll(/^-|-$/g, "");

const Tool = Schema.Struct({ name: Schema.String, _meta: Schema.Struct({ connector_id: Schema.String, connector_name: Schema.String }) });

export type Tool = typeof Tool.Type;

const isAppTool = Schema.is(Tool);
const decodePage = Schema.decodeUnknownEffect(Schema.Struct({ tools: Schema.Array(Schema.Unknown), nextCursor: Schema.optionalKey(Schema.NullOr(Schema.String)) }));
const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const isEnvelope = Schema.is(Schema.Struct({ id: Schema.Literal(1), result: Schema.optionalKey(Schema.Unknown) }));

const Request = Schema.Struct({
  jsonrpc: Schema.Literal("2.0"), method: Schema.String,
  id: Schema.optionalKey(Schema.Union([Schema.String, Schema.Number])), params: Schema.optionalKey(Schema.JsonObject),
});

export type Message = typeof Request.Type;

const isRequest = Schema.is(Request);

export type IncludesTool = (tool: Tool) => boolean;

export class AppsError extends Schema.TaggedError<AppsError>()("AppsError", { message: Schema.String }) {}

/** ChatGPT's connector MCP endpoint, reached with the host's Codex login. */
export type Apps = {
  /** Sends one JSON-RPC message, logging in again once when ChatGPT refuses the login. */
  readonly post: (message: Message) => Effect.Effect<HttpClientResponse.HttpClientResponse, AppsError | LoginError>;
  /** The app tools ChatGPT lists, kept for five minutes; a failed listing isn't kept. */
  readonly tools: Effect.Effect<ReadonlyArray<Tool>, AppsError | LoginError>;
  readonly connectors: Effect.Effect<ReadonlyArray<{ id: string; name: string; slug: string }>, AppsError | LoginError>;
};

const transport = (error: HttpClientError.HttpClientError) => new AppsError({ message: error.message });

/** The data of each message in a Server-Sent Events body. */
function sseData(text: string): Array<string> {
  const data: Array<string> = [];
  const parser = Sse.makeParser(event => {
    if (Predicate.isTagged(event, "Event") && event.data !== "") {
      data.push(event.data);
    }
  });

  // A body's last event may lack its closing blank line.
  parser.feed(`${text}\n\n`);

  return data;
}

export const makeApps = Effect.fn("chatgptApps.makeApps")(function* (url: string = endpoint, login: (refresh: boolean) => Effect.Effect<Login, LoginError> = codexLogin) {
  const client = yield* HttpClient.HttpClient;
  const credential = yield* Ref.make(Option.none<Login>());
  const lock = yield* Semaphore.make(1);

  const credentials = (rejected?: Login) => lock.withPermit(Effect.gen(function* () {
    const current = yield* Ref.get(credential);
    const now = yield* Clock.currentTimeMillis;

    if (Option.isSome(current) && current.value !== rejected && current.value.expires > now + 60_000) {
      return current.value;
    }
    const fresh = yield* login(Option.isSome(current));

    yield* Ref.set(credential, Option.some(fresh));

    return fresh;
  }));

  const send = (message: Message, granted: Login) => {
    let request = HttpClientRequest.post(url, { headers: { accept: "application/json, text/event-stream" } });

    if (granted.account) {
      request = HttpClientRequest.setHeader(request, "chatgpt-account-id", granted.account);
    }

    return client.execute(request.pipe(
      HttpClientRequest.bearerToken(granted.token),
      HttpClientRequest.bodyText(JSON.stringify(message), "application/json"),
    )).pipe(
      Effect.timeout("90 seconds"),
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
      Effect.provideService(HttpClient.TracerPropagationEnabled, false),
      Effect.catchTags({ HttpClientError: transport, TimeoutError: error => new AppsError({ message: error.message }) }),
    );
  };

  const post = Effect.fn("chatgptApps.post")(function* (message: Message) {
    const first = yield* credentials();
    const reply = yield* send(message, first);

    if (reply.status !== 401) {
      return reply;
    }
    yield* Effect.ignore(reply.arrayBuffer);

    return yield* send(message, yield* credentials(first));
  });

  const discover = Effect.gen(function* () {
    const tools: Array<Tool> = [];
    const seen = new Set<string>();
    let cursor: string | undefined;

    do {
      const response = yield* post({ jsonrpc: "2.0", id: 1, method: "tools/list", params: cursor ? { cursor } : {} });

      if (response.status < 200 || response.status >= 300) {
        return yield* new AppsError({ message: `ChatGPT app discovery returned HTTP ${response.status}` });
      }
      const text = yield* response.text.pipe(Effect.mapError(transport));
      const bodies = response.headers["content-type"]?.includes("text/event-stream") ? sseData(text) : [text];
      const envelopes = yield* Effect.forEach(bodies, body => decodeJson(body));
      const page = yield* decodePage(envelopes.find(isEnvelope)?.result).pipe(Effect.mapError(() => new AppsError({ message: "ChatGPT returned an invalid tool catalog" })));

      for (const tool of page.tools) {
        if (isAppTool(tool) && !internal.has(slug(tool._meta.connector_name))) {
          tools.push(tool);
        }
      }
      cursor = page.nextCursor ?? undefined;

      if (!cursor) {
        break;
      }

      if (seen.has(cursor) || seen.size >= 100) {
        return yield* new AppsError({ message: "Invalid ChatGPT catalog cursor" });
      }
      seen.add(cursor);
    } while (cursor);

    return tools;
  }).pipe(Effect.catchTag("SchemaError", error => new AppsError({ message: error.message })));

  const catalog = yield* Cache.makeWith((_: "tools") => discover, { capacity: 1, timeToLive: exit => Exit.isSuccess(exit) ? "5 minutes" : 0 });
  const tools = Cache.get(catalog, "tools");

  const connectors = Effect.gen(function* () {
    const names = new Map<string, string>();

    for (const { _meta } of yield* tools) {
      names.set(_meta.connector_id, _meta.connector_name);
    }

    return Array.from(names, ([id, name]) => ({ id, name, slug: slug(name) })).sort((a, b) => a.name.localeCompare(b.name));
  });

  return { post, tools, connectors } satisfies Apps;
});

export class ChatGPT extends Context.Service<ChatGPT, Apps>()("office/chatgpt-apps/ChatGPT") {}
export const layer = Layer.effect(ChatGPT, makeApps());

const decodeRequest = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

/** Answers one MCP request on a route: only the tools `includes` keeps are listed or called. */
export const serveMcp = Effect.fn("chatgptApps.serveMcp")(function* (apps: Apps, request: globalThis.Request, includes: IncludesTool) {
  if (request.method !== "POST") {
    return new Response(null, { status: 405, headers: { allow: "POST" } });
  }

  if (request.headers.has("origin")) {
    return new Response(null, { status: 403 });
  }

  return yield* Effect.gen(function* () {
    const msg = yield* decodeRequest(yield* Effect.tryPromise(() => request.text()));

    if (!isRequest(msg)) {
      return new Response(null, { status: 400 });
    }
    const result = (value: Schema.JsonObject) => Response.json({ jsonrpc: "2.0", id: msg.id, result: value });
    const error = (code: number, message: string) => Response.json({ jsonrpc: "2.0", id: msg.id, error: { code, message } });

    if (msg.method === "initialize") {
      return result({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "chatgpt-apps", version: "1" } });
    }

    if (msg.method === "ping") {
      return result({});
    }

    if (msg.method.startsWith("notifications/") && msg.id === undefined) {
      return new Response(null, { status: 202 });
    }

    if (msg.method !== "tools/list" && msg.method !== "tools/call") {
      return error(-32_601, "Method not supported");
    }
    const tools = (yield* apps.tools).filter(includes);

    if (msg.method === "tools/list") {
      return result({ tools });
    }

    if (!tools.some(tool => tool.name === msg.params?.name)) {
      return error(-32_602, "Unknown tool for this app");
    }
    const upstream = yield* apps.post({ jsonrpc: "2.0", id: msg.id, method: "tools/call", params: msg.params });

    return new Response(Stream.toReadableStream(upstream.stream), { status: upstream.status, headers: { "content-type": upstream.headers["content-type"] ?? "application/json" } });
  }).pipe(Effect.catch(() => Effect.succeed(Response.json({ error: "ChatGPT app request failed" }, { status: 502 }))));
});
