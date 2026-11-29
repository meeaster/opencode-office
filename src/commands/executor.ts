import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";

import { Effect, Schema } from "effect";
import { Command, Flag } from "effect/cli";

import { executorEnvFile, type Office, OfficeError, readEnvFile } from "../office.ts";
import { openDecodeOptions } from "../parse.ts";
import { emailPattern } from "../schema.ts";
import { ownerRecord, parsed, saveOwner, source } from "../features/secrets/secrets.ts";
import { atomicWrite } from "../lib/atomic-write.ts";
import { ports } from "../lib/ports.ts";
import { currentReporter, progress, say } from "../report/index.ts";
import { plain } from "../lib/plain.ts";
import { commandOffice, inReader, OfficeFlag } from "./invocation.ts";

export function executorUrl(): string {
  return `http://localhost:${ports().executor}`;
}

const Id = Schema.String.check(Schema.isMinLength(1));
const Context = Schema.Struct({ organization: Id });
const Configuration = Schema.Struct({ setup: Schema.Boolean });
const Organizations = Schema.Array(Schema.Struct({ id: Id, name: Schema.String }));
const Token = Schema.Struct({ key: Id });
const isEmail = Schema.is(Schema.String.check(Schema.isPattern(emailPattern)));

/** Auth responses and errors are never logged: they can contain passwords, keys and cookies. */
async function request(path: string, method = "GET", body?: string, cookie = ""): Promise<Response> {
  try {
    return await fetch(`${executorUrl()}${path}`, {
      method,
      headers: { origin: executorUrl(), "content-type": "application/json", cookie },
      body,
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    throw new OfficeError(`Executor request failed at ${path}; rerun office setup when reachable`);
  }
}

async function successful(path: string, method = "GET", body?: string, cookie = ""): Promise<Response> {
  const response = await request(path, method, body, cookie);

  if (!response.ok) throw new OfficeError(`Executor ${path}: HTTP ${response.status} (response withheld). Existing accounts were not reset; check the stored owner's login or authenticate in Executor, save an organization-bound token locally and rerun office setup`);

  return response;
}

/**
 * The organization the office's saved key works for, or undefined when there is none or Executor
 * refuses it. Any other answer throws: a failing Executor must never lead to a new key.
 */
export async function keyOrganization(office: Office): Promise<string | undefined> {
  const token = readEnvFile(executorEnvFile(office)).EXECUTOR_TOKEN;

  if (token === undefined || token === "") return undefined;

  const response = await fetch(`${executorUrl()}/api/context`, {
    headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10_000),
  });

  if (response.status === 401 || response.status === 403) return undefined;

  if (!response.ok) throw new OfficeError(`Executor token check: HTTP ${response.status}; not creating a replacement token`);

  return parsed(Context, await response.text(), "Executor context", openDecodeOptions).organization;
}

function saveKey(office: Office, token: string, organization: string): void {
  atomicWrite(executorEnvFile(office), `EXECUTOR_TOKEN=${token}\nEXECUTOR_ORGANIZATION=${organization}\n`);
}

/** Stored owner is written and round-trip decrypted BEFORE the setup POST, making retries safe. */
export async function bootstrapExecutor(office: Office, email?: string): Promise<void> {
  const working = await keyOrganization(office);

  if (working !== undefined) {
    const saved = readEnvFile(executorEnvFile(office));

    // A key saved before the file held its organization; the key itself tells which one it is.
    if (saved.EXECUTOR_ORGANIZATION !== working) saveKey(office, saved.EXECUTOR_TOKEN, working);

    say("reusing the working local office key", "Executor: ");

    return;
  }

  const configuration = parsed(Configuration, await (await successful("/api/auth/self-host/config")).text(), "Executor configuration", openDecodeOptions);
  const file = office.secrets?.executor_owner;

  if (file === undefined) throw new OfficeError("Executor needs authentication. Set secrets.executor_owner: secrets/executor-owner.enc.json in office.yaml and configure .sops.yaml; use sops to store the existing owner's email, password, name and organization in that record, then rerun office setup. Alternatively save an existing organization-bound EXECUTOR_TOKEN in the local office-executor.env. Existing accounts were not reset");

  let owner;

  if (existsSync(source(office, file))) {
    owner = ownerRecord(office);
  } else {
    if (!configuration.setup) throw new OfficeError(`Executor already has accounts. Preserve them: use sops to create ${file} with the existing owner's email, password, name and organization, or save an existing organization-bound EXECUTOR_TOKEN in the local office-executor.env. No account was reset`);

    if (!isEmail(email)) throw new OfficeError("a fresh Executor needs --owner-email <email> (or answer the interactive prompt)");

    owner = {
      email,
      password: randomBytes(32).toString("base64url"),
      name: `${office.name} owner`,
      organization: office.name,
    };

    saveOwner(office, file, owner);
    say(`Encrypted owner credentials saved to ${file}; review and commit this file with .sops.yaml and office.yaml`);

    // Deliberate terminal-only reveal; never send it to redirected logs or an agent transcript.
    // A reporter on a terminal shows it among the stage's notes.
    if (process.stdout.isTTY && process.stdin.isTTY) {
      if (currentReporter()?.interactive) say(`Generated Executor owner password (copy now): ${owner.password}`);
      else process.stdout.write(`Generated Executor owner password (copy now): ${owner.password}\n`);
    } else say("Owner password withheld from noninteractive output; retrieve deliberately with office executor credentials");
  }

  progress(configuration.setup ? `creating the Executor owner (${owner.email}) and its key` : "signing in to Executor for a new key");

  const path = configuration.setup ? "/api/auth/self-host/setup" : "/api/auth/sign-in/email";

  const body = configuration.setup
    ? { name: owner.name, email: owner.email, password: owner.password, organizationName: owner.organization }
    : { email: owner.email, password: owner.password };

  const login = await successful(path, "POST", JSON.stringify(body));
  const cookie = login.headers.getSetCookie().map((part) => part.split(";")[0]).join("; ");
  const organizations = parsed(Organizations, await (await successful("/api/auth/organization/list", "GET", undefined, cookie)).text(), "Executor organizations", openDecodeOptions);
  const organization = organizations.find((item) => item.name === owner.organization);

  if (organization === undefined) throw new OfficeError("stored owner's organization was not found; correct the encrypted owner record before retrying");

  const response = await successful("/api/auth/api-key/create", "POST", JSON.stringify({ name: "office", metadata: { organization: organization.id } }), cookie);
  const { key } = parsed(Token, await response.text(), "Executor token", openDecodeOptions);

  saveKey(office, key, organization.id);
  say("saved the instance-local office key", "Executor: ");
}

export function credentials(office: Office, passwordOnly: boolean): void {
  const owner = ownerRecord(office);

  if (passwordOnly) process.stdout.write(owner.password);
  else console.log(`Executor URL: ${executorUrl()}\nEmail: ${owner.email}\nPassword: ${owner.password}\nStored credentials; not a live password verification.`);
}

const credentialsCommand = Command.make(
  "credentials",
  { passwordOnly: Flag.Boolean("password-only").pipe(Flag.withoutNegation, Flag.withDescription("write exactly the password's bytes, without a newline, for a clipboard pipe"), Flag.withDefault(false)) },
  ({ passwordOnly }) => inReader(Effect.gen(function* () {
    const office = yield* commandOffice;

    yield* plain(() => credentials(office, passwordOnly));
  })),
).pipe(Command.withDescription("deliberately reveal the stored encrypted owner login, even offline"));

export const executorCommand = Command.make("executor").pipe(
  Command.withDescription("the office's Executor"),
  Command.withSubcommands([credentialsCommand]),
  Command.withGlobalFlags([OfficeFlag]),
);
