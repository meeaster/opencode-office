import { randomUUID } from "node:crypto";
import { dirname, join, posix } from "node:path";
import { Config, Effect, FileSystem, Option, Redacted, Schema } from "effect";
import { SecureRandom } from "effect/crypto";
import { Base64Url } from "effect/encoding";
import { Cookies, FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { PackageError } from "@office/core/sdk";
import type { OnboardInputs, PackageInputs } from "@office/core/sdk";
import { decrypt, encryptVerified, parsed, toolsOf } from "@office/core/secrets/sops";
import { client, localKey } from "./client.ts";
import { connectionFile, pointer } from "./connection.ts";
import type { Settings } from "./settings.ts";

type Inputs = PackageInputs<Settings>;
type Prompt = Pick<OnboardInputs<Settings>, "interactive" | "ask">;
const Email = Schema.String.check(Schema.isPattern(/^[\w+-]+(?:\.[\w+-]+)*@[\da-zA-Z]+(?:[.-][\da-zA-Z]+)*\.[a-zA-Z]{2,}$/u));
const validEmail = Schema.is(Email);
const Owner = Schema.Struct({
  email: Email,
  password: Schema.RedactedFromValue(Schema.NonEmptyString),
  name: Schema.NonEmptyString,
  organization: Schema.NonEmptyString,
});
const Configuration = Schema.Struct({ setup: Schema.Boolean });
const Organizations = Schema.Array(Schema.Struct({ id: Schema.NonEmptyString, name: Schema.String }));
const Token = Schema.Struct({ key: Schema.NonEmptyString });
const Context = Schema.Struct({ organization: Schema.NonEmptyString });

export const distinctStore = ({ office, settings }: Inputs) => office.serverSecrets && posix.normalize(office.serverSecrets) === posix.normalize(settings.owner_store)
  ? Effect.fail(new PackageError({ message: "owner_store must be distinct from secrets.server" }))
  : Effect.void;

export const credentials = Effect.fn("executor.credentials")(function* ({ office, machineData, settings }: Inputs) {
  const file = settings.owner_store;
  return yield* parsed(Owner, yield* decrypt(office.dir, file, yield* toolsOf(office.dir, machineData)), file);
});

const ownerEmail = Effect.fnUntraced(function* (given?: string, prompt?: Prompt) {
  const env = yield* Config.option(Config.String("EXECUTOR_OWNER_EMAIL")).pipe(Effect.orDie);
  let email = given ?? Option.getOrUndefined(env);
  if (!email && prompt?.interactive) {
    email = yield* prompt.ask({ kind: "text", message: "Executor owner email (dashboard login)", validate: value => validEmail(value) ? undefined : "An email address, like you@example.com" });
  }
  if (!validEmail(email)) {
    return yield* new PackageError({ message: "a fresh Executor needs a valid owner email; set EXECUTOR_OWNER_EMAIL or run office executor setup --owner-email <email>" });
  }
  return email;
});

const createOwner = Effect.fnUntraced(function* ({ office, machineData, settings }: Inputs, email: string) {
  const file = settings.owner_store;
  const fs = yield* FileSystem.FileSystem;
  if (!(yield* fs.exists(join(office.dir, ".sops.yaml")))) {
    return yield* new PackageError({ message: "Executor needs SOPS/age; configure .sops.yaml or run office setup --generate-age-key" });
  }
  const tools = yield* toolsOf(office.dir, machineData);
  const password = yield* Effect.gen(function* () {
    const random = yield* SecureRandom.SecureRandom;
    return Base64Url.encode(yield* random.randomBytes(32));
  }).pipe(Effect.provide(SecureRandom.layerWebCrypto));
  const owner = { email, password, name: `${office.name} owner`, organization: office.name };
  yield* encryptVerified(office.dir, file, Redacted.make(JSON.stringify(owner)), tools);
  return { ...owner, password: Redacted.make(password) };
});

// Both files are watched: readers must see a complete replacement.
const publishFile = Effect.fnUntraced(function* (path: string, text: string) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.makeDirectory(dirname(path), { recursive: true });
  const temporary = `${path}.${randomUUID()}.new`;
  yield* fs.writeFileString(temporary, text, { mode: 0o600, flag: "wx" }).pipe(
    Effect.andThen(fs.rename(temporary, path)),
    Effect.ensuring(fs.remove(temporary, { force: true }).pipe(Effect.ignore)),
  );
});

const saveKey = (file: string, key: string, organization: string) =>
  publishFile(file, `EXECUTOR_TOKEN=${key}\nEXECUTOR_ORGANIZATION=${organization}\n`);

// Session cookies, submitted passwords and auth responses must never reach diagnostics.
const auth = Effect.fnUntraced(function* (url: string, path: string, cookie: string = "", body?: Redacted.Redacted<string>) {
  const request = HttpClientRequest.make(body ? "POST" : "GET")(`${url}/api/auth/${path}`, { headers: { origin: url, cookie } });
  const http = yield* HttpClient.HttpClient;
  return yield* http.execute(body ? HttpClientRequest.bodyText(request, Redacted.value(body), "application/json") : request).pipe(
    Effect.flatMap(response => Effect.gen(function* () {
      if (response.status < 200 || response.status >= 300) {
        return yield* new PackageError({ message: `Executor ${path}: HTTP ${response.status} (response withheld); check the stored owner's login` });
      }
      return { body: Redacted.make(yield* response.text), cookie: Cookies.toCookieHeader(response.cookies) };
    })),
    Effect.catchTag("HttpClientError", () => Effect.fail(new PackageError({ message: `Executor request failed at ${path}` }))),
    Effect.timeoutOrElse({ duration: 30_000, orElse: () => Effect.fail(new PackageError({ message: `Executor timed out at ${path}` })) }),
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
  );
}, Effect.provide(FetchHttpClient.layer));

const mint = Effect.fnUntraced(function* (url: string, envFile: string, fresh: boolean, owner: typeof Owner.Type) {
  const body = Redacted.make(JSON.stringify({
    email: owner.email, password: Redacted.value(owner.password),
    ...(fresh && { name: owner.name, organizationName: owner.organization }),
  }));
  const { cookie } = yield* auth(url, fresh ? "self-host/setup" : "sign-in/email", "", body);
  const listed = yield* auth(url, "organization/list", cookie);
  const organizations = yield* parsed(Organizations, listed.body, "Executor organizations");
  const organization = organizations.find(item => item.name === owner.organization);
  if (!organization) {
    return yield* new PackageError({ message: "stored owner's organization was not found; correct the encrypted owner record before retrying" });
  }
  const created = yield* auth(url, "api-key/create", cookie, Redacted.make(JSON.stringify({ name: "office", metadata: { organization: organization.id } })));
  const { key } = yield* parsed(Token, created.body, "Executor token");
  yield* saveKey(envFile, key, organization.id);
  return Redacted.make(key);
});

export const publish = Effect.fn("executor.publish")(function* ({ office, settings, machineData }: Inputs) {
  const value = pointer(machineData, settings.port);
  yield* publishFile(join(office.dir, connectionFile), `${JSON.stringify(value)}\n`);
});

export const ensureKey = Effect.fn("executor.ensureKey")(function* (inputs: Inputs, setup?: { email?: string; prompt?: Prompt }) {
  const { office, settings, machineData } = inputs;
  yield* distinctStore(inputs);
  const { url, envFile } = pointer(machineData, settings.port);
  const key = yield* localKey(envFile);
  if (key) {
    const { token } = key;
    const context = yield* client({ url, ...key })("GET", "/api/context", undefined, { timeout: 10_000 }).pipe(
      Effect.catchTag("ExecutorRequestError", error => !key.override && (error.status === 401 || error.status === 403) ? Effect.succeed(undefined) : Effect.fail(error)),
    );
    if (context !== undefined) {
      if (!Schema.is(Context)(context)) {
        return yield* new PackageError({ message: "invalid Executor context; not creating a replacement key" });
      }
      if (!key.override && !key.organization) {
        yield* saveKey(envFile, Redacted.value(token), context.organization);
      }
      return { token, createdOwner: false, reused: true };
    }
  }
  const fs = yield* FileSystem.FileSystem;
  const stored = yield* fs.exists(join(office.dir, settings.owner_store));
  if (!stored && !setup) {
    return undefined;
  }
  const config = yield* auth(url, "self-host/config");
  const { setup: fresh } = yield* parsed(Configuration, config.body, "Executor configuration");
  if (!stored && !fresh) {
    return yield* new PackageError({ message: `Executor already has accounts; restore ${settings.owner_store} or restore the organization key file ${envFile}. No account was reset` });
  }
  const owner = stored ? yield* credentials(inputs) : yield* createOwner(inputs, yield* ownerEmail(setup?.email, setup?.prompt));
  return { token: yield* mint(url, envFile, fresh, owner), createdOwner: !stored, reused: false };
});
