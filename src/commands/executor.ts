import { Effect, FileSystem, Redacted, Result, Schema } from "effect";
import type { SchemaAST } from "effect";
import { Command, Flag } from "effect/cli";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Cookies from "effect/http/Cookies";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import { executorEnvFile, OfficeError, readEnvFile } from "../office.ts";
import type { Office } from "../office.ts";
import { decode, openDecodeOptions, parseJson } from "../parse.ts";
import { emailPattern } from "../schema.ts";
import { ownerRecord, saveOwner } from "../../packages/secrets/owner.ts";
import { source } from "../../packages/secrets/store.ts";
import { secretsTools } from "../features/tools/host-tools.ts";
import { fromPackage } from "../office-error.ts";
import { connection, writeExecutorAddress } from "../features/executor/executor.ts";
import { atomicWrite } from "../lib/atomic-write.ts";
import { executorPort } from "../lib/env.ts";
import { currentReporter, progress, say } from "../report/index.ts";
import { commandOffice, inReader, OfficeFlag, write } from "./invocation.ts";

const executorUrl = executorPort.pipe(Effect.map(port => `http://localhost:${port}`));

const Id = Schema.String.check(Schema.isMinLength(1));
const Context = Schema.Struct({ organization: Id });
const Configuration = Schema.Struct({ setup: Schema.Boolean });
const Organizations = Schema.Array(Schema.Struct({ id: Id, name: Schema.String }));
const Token = Schema.Struct({ key: Id });
const isEmail = Schema.is(Schema.String.check(Schema.isPattern(emailPattern)));

/** Executor's JSON answer `text` read with `schema`; a failure names `label` and withholds the contents. */
function parsed<S extends Schema.ConstraintDecoder<unknown>>(schema: S, text: string, label: string, options?: SchemaAST.ParseOptions): Effect.Effect<S["Type"], OfficeError> {
  return Effect.gen(function* () {
    const document = parseJson(text);

    if (Result.isFailure(document)) {
      return yield* new OfficeError({ message: `${label}: expected valid JSON (contents withheld)` });
    }
    const result = decode(schema, document.success, options);

    if (Result.isFailure(result)) {
      return yield* new OfficeError({ message: `${label}: invalid fields (contents withheld)` });
    }

    return result.success;
  });
}

/** An answer from Executor: its status, its body and the cookies it set, read within the request's time. */
type Answer = { status: number; ok: boolean; body: string; cookie: string };

/** Sends `request` and reads the answer within `timeout` milliseconds; a request that fails or times out is `failed`. */
const send = Effect.fnUntraced(function* (request: HttpClientRequest.HttpClientRequest, timeout: number, failed: () => OfficeError) {
  const client = yield* HttpClient.HttpClient;

  return yield* client.execute(request).pipe(
    Effect.flatMap((response) => Effect.map(response.text, (body): Answer => ({ status: response.status, ok: response.status >= 200 && response.status < 300, body, cookie: Cookies.toCookieHeader(response.cookies) }))),
    Effect.catchTag("HttpClientError", () => Effect.fail(failed())),
    Effect.timeoutOrElse({ duration: timeout, orElse: () => Effect.fail(failed()) }),
  );
});

/** Auth responses and errors are never logged: they can contain passwords, keys and cookies. */
const request = Effect.fnUntraced(function* (path: string, method: "GET" | "POST" = "GET", body?: Redacted.Redacted<string>, cookie: string = "") {
  const url = yield* executorUrl;
  const headers = HttpClientRequest.make(method)(`${url}${path}`, { headers: { origin: url, "content-type": "application/json", cookie } });

  return yield* send(body === undefined ? headers : HttpClientRequest.bodyText(headers, Redacted.value(body), "application/json"), 30_000, () => new OfficeError({ message: `Executor request failed at ${path}; rerun office setup when reachable` }));
});

const successful = Effect.fnUntraced(function* (path: string, method: "GET" | "POST" = "GET", body?: Redacted.Redacted<string>, cookie: string = "") {
  const answer = yield* request(path, method, body, cookie);

  if (!answer.ok) {
    return yield* new OfficeError({ message: `Executor ${path}: HTTP ${answer.status} (response withheld). Existing accounts were not reset; check the stored owner's login or authenticate in Executor, save an organization-bound token locally and rerun office setup` });
  }

  return answer;
});

/**
 * The organization the office's saved key works for, or undefined when there is none or Executor
 * refuses it. Any other answer fails: a failing Executor must never lead to a new key.
 */
export const keyOrganization = Effect.fn("executor.keyOrganization")(function* (office: Office) {
  const saved = (yield* readEnvFile(executorEnvFile(office))).EXECUTOR_TOKEN;

  if (saved === undefined || saved === "") {
    return undefined;
  }

  const token = Redacted.make(saved);
  const url = yield* executorUrl;
  const check = HttpClientRequest.get(`${url}/api/context`, { headers: { authorization: `Bearer ${Redacted.value(token)}` } });
  const answer = yield* send(check, 10_000, () => new OfficeError({ message: "Executor request failed at /api/context; rerun office setup when reachable" }));

  if (answer.status === 401 || answer.status === 403) {
    return undefined;
  }

  if (!answer.ok) {
    return yield* new OfficeError({ message: `Executor token check: HTTP ${answer.status}; not creating a replacement token` });
  }

  return (yield* parsed(Context, answer.body, "Executor context", openDecodeOptions)).organization;
});

/** Saves the key, then writes the address again, which tells the office plugin to read the key anew. */
const saveKey = Effect.fnUntraced(function* (office: Office, token: Redacted.Redacted<string>, organization: string) {
  yield* atomicWrite(executorEnvFile(office), `EXECUTOR_TOKEN=${Redacted.value(token)}\nEXECUTOR_ORGANIZATION=${organization}\n`);
  yield* writeExecutorAddress(office);
});

/** A new owner password: 32 random bytes, base64url. */
const newPassword = Effect.gen(function* () {
  const random = yield* SecureRandom.SecureRandom;

  return Redacted.make(Base64Url.encode(yield* random.randomBytes(32)));
}).pipe(Effect.provide(SecureRandom.layerWebCrypto));

/** The Executor owner's login, its password kept out of anything printed. */
type OwnerLogin = { email: string; password: Redacted.Redacted<string>; name: string; organization: string };

/**
 * The owner's login: the encrypted record `file` when it exists, else a new owner for a fresh
 * Executor, saved to `file` and round-trip decrypted before anything is sent.
 */
const ownerLogin = Effect.fnUntraced(function* (office: Office, file: string, fresh: boolean, email: string | undefined) {
  const fs = yield* FileSystem.FileSystem;
  const stored = yield* fromPackage(source(office.dir, file));

  if (yield* fs.exists(stored).pipe(Effect.orElseSucceed(() => false))) {
    return yield* fromPackage(ownerRecord(office.dir, file, secretsTools(office), emailPattern));
  }

  if (!fresh) {
    return yield* new OfficeError({ message: `Executor already has accounts. Preserve them: use sops to create ${file} with the existing owner's email, password, name and organization, or save an existing organization-bound EXECUTOR_TOKEN in the local office-executor.env. No account was reset` });
  }

  if (!isEmail(email)) {
    return yield* new OfficeError({ message: "a fresh Executor needs --owner-email <email> (or answer the interactive prompt)" });
  }

  const created = { email, password: yield* newPassword, name: `${office.name} owner`, organization: office.name } satisfies OwnerLogin;

  yield* fromPackage(saveOwner(office.dir, file, created, yield* secretsTools(office), emailPattern));
  yield* say(`Encrypted owner credentials saved to ${file}; review and commit this file with .sops.yaml and office.yaml`);

  // Deliberate terminal-only reveal; never send it to redirected logs or an agent transcript.
  // A reporter on a terminal shows it among the stage's notes.
  if (process.stdout.isTTY && process.stdin.isTTY) {
    const revealed = `Generated Executor owner password (copy now): ${Redacted.value(created.password)}`;

    if ((yield* currentReporter)?.interactive) {
      yield* say(revealed);
    } else {
      yield* write(`${revealed}\n`);
    }
  } else {
    yield* say("Owner password withheld from noninteractive output; retrieve deliberately with office executor credentials");
  }

  return created;
});

/** Stored owner is written and round-trip decrypted BEFORE the setup POST, making retries safe. */
export const bootstrapExecutor = Effect.fn("executor.bootstrap")(function* (office: Office, email?: string) {
  const working = yield* keyOrganization(office);

  if (working !== undefined) {
    const saved = yield* readEnvFile(executorEnvFile(office));

    // A key saved before the file held its organization; the key itself tells which one it is.
    if (saved.EXECUTOR_ORGANIZATION !== working) {
      yield* saveKey(office, Redacted.make(saved.EXECUTOR_TOKEN), working);
    }

    yield* say("reusing the working local office key", "Executor: ");

    return;
  }

  const configured = yield* successful("/api/auth/self-host/config");
  const configuration = yield* parsed(Configuration, configured.body, "Executor configuration", openDecodeOptions);
  const file = office.secrets?.executor_owner;

  if (file === undefined) {
    return yield* new OfficeError({ message: "Executor needs authentication. Set secrets.executor_owner: secrets/executor-owner.enc.json in office.yaml and configure .sops.yaml; use sops to store the existing owner's email, password, name and organization in that record, then rerun office setup. Alternatively save an existing organization-bound EXECUTOR_TOKEN in the local office-executor.env. Existing accounts were not reset" });
  }

  const owner = yield* ownerLogin(office, file, configuration.setup, email);

  yield* progress(configuration.setup ? `creating the Executor owner (${owner.email}) and its key` : "signing in to Executor for a new key");

  const path = configuration.setup ? "/api/auth/self-host/setup" : "/api/auth/sign-in/email";

  const body = Redacted.make(JSON.stringify(configuration.setup
    ? { name: owner.name, email: owner.email, password: Redacted.value(owner.password), organizationName: owner.organization }
    : { email: owner.email, password: Redacted.value(owner.password) }));

  const login = yield* successful(path, "POST", body);
  const listed = yield* successful("/api/auth/organization/list", "GET", undefined, login.cookie);
  const organizations = yield* parsed(Organizations, listed.body, "Executor organizations", openDecodeOptions);
  const organization = organizations.find((item) => item.name === owner.organization);

  if (organization === undefined) {
    return yield* new OfficeError({ message: "stored owner's organization was not found; correct the encrypted owner record before retrying" });
  }

  const created = yield* successful("/api/auth/api-key/create", "POST", Redacted.make(JSON.stringify({ name: "office", metadata: { organization: organization.id } })), login.cookie);
  const { key } = yield* parsed(Token, created.body, "Executor token", openDecodeOptions);

  yield* saveKey(office, Redacted.make(key), organization.id);
  yield* say("saved the instance-local office key", "Executor: ");
});

export const credentials = Effect.fn("executor.credentials")(function* (office: Office, passwordOnly: boolean) {
  const owner = yield* fromPackage(ownerRecord(office.dir, office.secrets?.executor_owner, secretsTools(office), emailPattern));
  const password = owner.password;

  if (passwordOnly) {
    return yield* write(Redacted.value(password));
  }

  yield* write(`Executor URL: ${yield* executorUrl}\nEmail: ${owner.email}\nPassword: ${Redacted.value(password)}\nStored credentials; not a live password verification.\n`);
});

const credentialsCommand = Command.make(
  "credentials",
  { passwordOnly: Flag.Boolean("password-only").pipe(Flag.withoutNegation, Flag.withDescription("write exactly the password's bytes, without a newline, for a clipboard pipe"), Flag.withDefault(false)) },
  ({ passwordOnly }) => inReader(Effect.gen(function* () {
    const office = yield* commandOffice;

    yield* credentials(office, passwordOnly);
  })),
).pipe(Command.withDescription("deliberately reveal the stored encrypted owner login, even offline"));

/** The key's exact bytes, for a program reading a pipe; refused on a terminal. */
export const token = Effect.fn("executor.token")(function* (office: Office) {
  if (yield* Effect.sync(() => process.stdout.isTTY === true)) {
    return yield* new OfficeError({ message: "office executor token writes the office's Executor key for a program to read, such as the office plugin; pipe it to one instead of a terminal" });
  }

  const { token } = yield* connection(office);

  yield* write(Redacted.value(token));
});

// Reads only the office's state, so it runs here, not in a reader: it works with no published
// package set, or one whose packages fail to load.
const tokenCommand = Command.make(
  "token",
  {},
  () => Effect.gen(function* () {
    yield* token(yield* commandOffice);
  }),
).pipe(Command.withDescription("write the office's Executor key, exactly as stored, for a program to read from a pipe; refused on a terminal"));

export const executorCommand = Command.make("executor").pipe(
  Command.withDescription("the office's Executor"),
  Command.withSubcommands([credentialsCommand, tokenCommand]),
  Command.withGlobalFlags([OfficeFlag]),
);
