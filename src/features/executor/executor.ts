// The office's connection to its Executor, which the runtime owns: the token and the OpenCode
// password are read here and never handed out. The CLI's own commands use the connection directly;
// packages get `ExecutorAccess`, which keeps both secrets inside this module.
import { join } from "node:path";
import { Effect, FileSystem, Option, Redacted, Result, Schema } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpMethod } from "effect/http";

import { ExecutorRequestError, PackageError } from "../../../sdk/index.ts";
import type { ExecutorAccess, JsonValue, OpenCodeLink } from "../../../sdk/index.ts";
import { executorPort, opencodePassword as passwordVariable } from "../../lib/env.ts";
import { executorEnvFile, OfficeError, readEnvFile } from "../../office.ts";
import type { Office } from "../../office.ts";
import { decode, openDecodeOptions, parseJson } from "../../parse.ts";

export type Connection = { url: string; token: Redacted.Redacted<string> };

/**
 * The office's Executor address and key from its state. Undefined when there is no key, a blank
 * one included, which is what "no Executor configured" means.
 */
const stored = Effect.fnUntraced(function* (office: Office) {
  const found = (yield* readEnvFile(executorEnvFile(office))).EXECUTOR_TOKEN;

  if (!found?.trim()) {
    return undefined;
  }

  return { url: `http://localhost:${yield* executorPort}`, token: Redacted.make(found) } satisfies Connection;
});

/** Executor's address, on its published port, and the office's key. */
export const connection = Effect.fn("executor.connection")(function* (office: Office) {
  const found = yield* stored(office);

  if (found === undefined) {
    return yield* new OfficeError({ message: `no Executor token: office setup saves the office's key in ${executorEnvFile(office)}` });
  }

  return found;
});

/**
 * Executor's published address, in the office's gitignored `.opencode/office-executor.url`, where
 * the office package's plugin finds it. The plugin asks `office executor token` for the key each time
 * the file changes, so whatever saves a key writes it again.
 */
export const executorAddressFile = ".opencode/office-executor.url";

export const writeExecutorAddress = Effect.fn("executor.writeAddress")(function* (office: Office) {
  const fs = yield* FileSystem.FileSystem;
  const path = join(office.dir, executorAddressFile);

  yield* fs.makeDirectory(join(office.dir, ".opencode"), { recursive: true });
  yield* fs.writeFileString(path, `http://localhost:${yield* executorPort}\n`);
}, Effect.catchTag("PlatformError", error => Effect.fail(new OfficeError({ message: error.message }))));

/** Calls Executor's HTTP API: the parsed JSON answer, or null for an empty one; the caller decodes it. */
export type Call = (method: string, path: string, body?: JsonValue, options?: { timeout?: number }) => Effect.Effect<JsonValue, ExecutorRequestError, HttpClient.HttpClient>;

const isJson = Schema.decodeUnknownResult(Schema.Json);

/**
 * Requests against the connection's Executor only: `path` must start with one `/` and stay on its
 * origin, and a redirect is refused rather than followed, so the token never goes elsewhere. An
 * error names the method, path, status and response, with the token masked, and carries the status.
 */
export function client({ url, token: redacted }: Connection): Call {
  const origin = new URL(url).origin;

  return (method: string, path: string, body?: JsonValue, { timeout = 300_000 }: { timeout?: number } = {}) => Effect.gen(function* () {
    const refused = (why: string) => new ExecutorRequestError({ message: `${method} ${path}: ${why}` });

    if (!path.startsWith("/") || path.startsWith("//")) {
      return yield* refused("an Executor request takes a path starting with /, not an address");
    }
    const target = yield* Effect.try({ try: () => new URL(`${url}${path}`), catch: error => refused(error instanceof Error ? error.message : String(error)) });

    if (target.origin !== origin) {
      return yield* refused("the path leaves the office's Executor");
    }
    const verb = method.toUpperCase();

    if (!HttpMethod.isHttpMethod(verb)) {
      return yield* refused("not an HTTP method");
    }
    const token = Redacted.value(redacted);
    const request = HttpClientRequest.make(verb)(target, { headers: { authorization: `Bearer ${token}` } });
    const http = yield* HttpClient.HttpClient;

    const { status, text } = yield* http.execute(body === undefined ? request : HttpClientRequest.bodyText(request, JSON.stringify(body), "application/json")).pipe(
      Effect.flatMap(response => Effect.map(response.text, text => ({ status: response.status, text }))),
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
      Effect.catchTag("HttpClientError", error => Effect.fail(refused(error.reason.cause instanceof Error ? error.reason.cause.message : error.message))),
      Effect.timeoutOrElse({ duration: timeout, orElse: () => Effect.fail(refused(`Executor didn't answer within ${timeout} ms`)) }),
    );

    if (status >= 300 && status < 400) {
      return yield* new ExecutorRequestError({ message: `${method} ${path}: HTTP ${status}: Executor redirected the request, which is refused`, status });
    }

    if (status < 200 || status >= 300) {
      return yield* new ExecutorRequestError({ message: `${method} ${path}: HTTP ${status} ${text.replaceAll(token, "***")}`, status });
    }

    const answer = Result.flatMap(parseJson(text === "" ? "null" : text), value => Result.mapError(isJson(value), error => error.message));

    if (Result.isFailure(answer)) {
      return yield* refused(answer.failure);
    }

    return answer.success;
  });
}

/** The credential host of the OpenCode server as Executor reaches it, such as host.docker.internal:4096. */
function opencodeHost(server: NonNullable<Office["opencode"]>): string {
  return new URL(server.containerUrl).host;
}

/**
 * The host an OpenCode account was connected for, from its label; undefined for a label without
 * one. Accounts keep the hosts they were connected with and Executor's API doesn't show them, so
 * the label records it.
 */
function accountHost(label: string): string | undefined {
  return / at (\S+)\)$/.exec(label)?.[1];
}

const AppList = Schema.Array(Schema.Struct({
  id: Schema.String,
  slug: Schema.String,
  requirements: Schema.optionalKey(Schema.NullOr(Schema.Struct({ accounts: Schema.optionalKey(Schema.NullOr(Schema.Record(Schema.String, Schema.Struct({ scope: Schema.optionalKey(Schema.NullOr(Schema.String)) })))) }))),
}));

const AccountLinks = Schema.Array(Schema.Struct({ requirement: Schema.String, account: Schema.Struct({ id: Schema.String, label: Schema.String }) }));

const Organization = Schema.Struct({ organization: Schema.String });

const Created = Schema.Struct({ id: Schema.String });

/** Executor's answer `value`, decoded with `schema`. */
function parsed<S extends Schema.ConstraintDecoder<unknown>>(schema: S, value: unknown) {
  const result = decode(schema, value, openDecodeOptions);

  return Result.isSuccess(result) ? Effect.succeed(result.success) : Effect.fail(new OfficeError({ message: `Executor: ${result.failure.join("; ")}` }));
}

/** The OpenCode server's password, from the environment or the office state's secrets.env. */
const opencodePassword = Effect.fnUntraced(function* (office: Office) {
  const set = yield* passwordVariable;

  if (Option.isSome(set)) {
    return set.value;
  }
  const stored = (yield* readEnvFile(join(office.state, "secrets.env"))).OPENCODE_PASSWORD;

  if (stored === undefined) {
    return yield* new OfficeError({ message: "OPENCODE_PASSWORD is missing from the office state's secrets.env" });
  }

  return Redacted.make(stored);
});

/**
 * Links app `slug` to the OpenCode account for the server's current host when it declares an
 * `opencode` app account and isn't linked to one. An account another app already links for this
 * host is reused; one is created only when no app has one, through the same connection form a
 * browser would fill, with the office's server password, which never leaves this function.
 */
const linkOpenCode = Effect.fnUntraced(function* (office: Office, call: Call, slug: string) {
  const { organization } = yield* parsed(Organization, yield* call("GET", "/api/context"));
  const base = `/api/organizations/${organization}`;
  const apps = yield* parsed(AppList, yield* call("GET", `${base}/apps`));
  const app = apps.find((entry) => entry.slug === slug);

  if (app === undefined) {
    return yield* new OfficeError({ message: `no Executor app ${slug} to link to OpenCode` });
  }

  if (app.requirements?.accounts?.opencode?.scope !== "app") {
    return { outcome: "not-required" } satisfies OpenCodeLink;
  }
  if (office.opencode === undefined) {
    return yield* new OfficeError({ message: "OpenCode account requires an OpenCode server in office.ts" });
  }
  const host = opencodeHost(office.opencode);
  const linked = (id: string) => call("GET", `${base}/apps/${id}/accounts/app`).pipe(Effect.flatMap(answer => parsed(AccountLinks, answer)), Effect.map(links => links.find((link) => link.requirement === "opencode" && accountHost(link.account.label) === host)));
  const own = yield* linked(app.id);

  if (own !== undefined) {
    return { outcome: "unchanged", account: own.account.id } satisfies OpenCodeLink;
  }

  for (const other of apps) {
    if (other.id === app.id || other.requirements?.accounts?.opencode?.scope !== "app") {
      continue;
    }
    const found = yield* linked(other.id);

    if (found === undefined) {
      continue;
    }
    yield* call("PUT", `${base}/apps/${app.id}/accounts/app/opencode/${found.account.id}`);

    return { outcome: "linked", account: found.account.id } satisfies OpenCodeLink;
  }

  const password = yield* opencodePassword(office);
  const started = yield* parsed(Created, yield* call("POST", `${base}/apps/${app.id}/accounts/app/opencode/connections`, {}));

  const created = yield* call("POST", `${base}/connections/${started.id}/submit`, {
    method: "password",
    label: `OpenCode (${office.name} office at ${host})`,
    fields: { password: Redacted.value(password) },
  }).pipe(
    Effect.flatMap(answer => parsed(Created, answer)),
    // The response to a form carrying the password isn't repeated.
    Effect.catch(error => Effect.fail(new OfficeError({ message: `connecting ${slug}'s OpenCode account failed${error instanceof ExecutorRequestError && error.status !== undefined ? `: HTTP ${error.status}` : ""}` }))),
  );

  return { outcome: "connected", account: created.id } satisfies OpenCodeLink;
});

const checkRefusal = (what: string) => `${what}: a package's check only reports; it can't change Executor`;

/**
 * What a package's command, `up` or `check` gets to reach the office's Executor, or undefined when
 * the runtime has no Executor token. A check's access only reads: anything but GET fails. Its
 * Effects run with the services and environment of the caller that built it, its HTTP client
 * included, since a package's Effects get only the platform services.
 */
export const executorAccess = Effect.fn("executor.executorAccess")(function* (office: Office, { readOnly = false }: { readOnly?: boolean } = {}) {
  const found = yield* stored(office);

  if (found === undefined) {
    return undefined;
  }
  const services = yield* Effect.context<HttpClient.HttpClient | FileSystem.FileSystem>();
  const call = client(found);

  const access: ExecutorAccess = {
    request: (method: string, path: string, body?: JsonValue, options?: { timeout?: number }) => {
      if (readOnly && method.toUpperCase() !== "GET") {
        return Effect.fail(new ExecutorRequestError({ message: checkRefusal(`${method} ${path}`) }));
      }

      return call(method, path, body, options).pipe(Effect.provide(services));
    },
    linkOpenCode: (slug: string) => readOnly
      ? Effect.fail(new PackageError({ message: checkRefusal(`linking ${slug} to OpenCode`) }))
      : linkOpenCode(office, call, slug).pipe(Effect.mapError(error => new PackageError({ message: error.message })), Effect.provide(services)),
  };

  return office.opencode === undefined ? access : { ...access, opencode: { url: office.opencode.containerUrl, directory: office.opencode.directory } };
});
