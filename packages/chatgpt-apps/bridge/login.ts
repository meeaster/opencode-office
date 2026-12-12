// The bridge is a Bun bundle of `effect` alone, with no Effect platform layer, so Codex runs
// through Node's child_process, held in a Scope that ends it.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { Effect, Option, Queue, Redacted, Schema, Stream } from "effect";
import { Base64Url } from "effect/encoding";

export class LoginError extends Schema.TaggedError<LoginError>()("LoginError", { message: Schema.String }) {}

const Reply = Schema.Struct({ id: Schema.optionalKey(Schema.Unknown), result: Schema.optionalKey(Schema.Unknown) });

const decodeReply = Schema.decodeUnknownEffect(Schema.fromJsonString(Reply));

const decodeStatus = Schema.decodeUnknownEffect(Schema.Struct({ authMethod: Schema.Literal("chatgpt"), authToken: Schema.String }));

const decodeClaims = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Struct({
  exp: Schema.Number,
  "https://api.openai.com/auth": Schema.optionalKey(Schema.Struct({ chatgpt_account_id: Schema.optionalKey(Schema.String) })),
})));

export interface Login {
  token: Redacted.Redacted<string>;
  account?: string;
  expires: number;
}

/** Codex's app server, ended with the scope: its stdin to write requests to, and its stdout's lines. */
const appServer = Effect.acquireRelease(
  Effect.sync(() => {
    const child = spawn("codex", ["app-server", "--listen", "stdio://"], { stdio: ["pipe", "pipe", "ignore"] });
    const lines = createInterface({ input: child.stdout });

    return { child, lines };
  }),
  ({ child, lines }) => Effect.sync(() => {
    lines.close();
    child.stdin.end();
    child.kill();
  }),
);

// Codex owns credential storage and refresh. Keep its RPC replies off stdout and out of errors.
export const codexLogin = Effect.fn("chatgptApps.codexLogin")(function* (refresh: boolean) {
  return yield* Effect.scoped(Effect.gen(function* () {
    const { child, lines } = yield* appServer;
    const send = (id: number, method: "initialize" | "getAuthStatus", params: Schema.JsonObject) => Effect.sync(() => child.stdin.write(JSON.stringify({ id, method, params }) + "\n"));

    // The lines end when Codex exits, can't start, or its stdin breaks.
    const replies = Stream.callback<string>(queue => Effect.sync(() => {
      const end = (Queue.endUnsafe<string, never>).bind(null, queue);

      lines.on("line", line => Queue.offerUnsafe(queue, line));
      lines.once("close", end);
      child.once("error", end);
      child.stdin.on("error", end);
    }));

    yield* send(1, "initialize", { clientInfo: { name: "office-chatgpt-apps", version: "1" }, capabilities: {} });

    const answer = yield* replies.pipe(
      Stream.mapEffect(line => decodeReply(line)),
      Stream.tap(reply => reply.id === 1 && reply.result ? send(2, "getAuthStatus", { includeToken: true, refreshToken: refresh }) : Effect.void),
      Stream.filter(reply => reply.id === 2),
      Stream.runHead,
      Effect.timeoutOption("12 seconds"),
      Effect.map(Option.flatten),
    );

    if (Option.isNone(answer)) {
      return yield* Effect.fail(undefined);
    }
    const status = yield* decodeStatus(answer.value.result);
    const payload = yield* Effect.fromResult(Base64Url.decodeString(status.authToken.split(".")[1] ?? "")).pipe(Effect.flatMap(decodeClaims));
    const account = payload["https://api.openai.com/auth"]?.chatgpt_account_id;
    const login: Login = { token: Redacted.make(status.authToken), expires: payload.exp * 1000 };

    return account === undefined ? login : { ...login, account };
  })).pipe(
    // The protocol can contain credentials; report only the recovery step.
    Effect.mapError(() => new LoginError({ message: "Could not obtain a ChatGPT login from Codex. Check `codex login status` on the bridge host." })),
  );
});
