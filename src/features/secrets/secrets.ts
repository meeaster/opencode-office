// SOPS runs only on the host. Plaintext travels over stdin/stdout, never command arguments.
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

import { Effect, FileSystem, Redacted, Schema, type SchemaAST, Stream } from "effect";
import { ChildProcess } from "effect/process";

import { atomicWrite } from "../../lib/atomic-write.ts";
import { plain } from "../../lib/plain.ts";
import { requireOfficeTool } from "../tools/host-tools.ts";
import { type Office, OfficeError } from "../../office.ts";
import { decode } from "../../parse.ts";
import { emailPattern, keysAre, ServerVariable } from "../../schema.ts";
import { say } from "../../report/index.ts";

function identityFile(): string {
  return process.env.SOPS_AGE_KEY_FILE ?? join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "sops/age/keys.txt");
}

function requireExternal(office: Office, path: string, label: string): void {
  const location = relative(office.dir, resolve(path));

  if (!location.startsWith("..") && !isAbsolute(location)) throw new OfficeError(`${label} must be outside the office repository, which is mounted into OpenCode`);
}

export function requireHostIdentity(office: Office): string {
  const key = resolve(identityFile());
  const withinState = relative(office.state, resolve(key));

  requireExternal(office, key, "the age private identity");

  if (!withinState.startsWith("..") && !isAbsolute(withinState)) throw new OfficeError("the age private identity must be outside office runtime state; parts of that state are mounted into OpenCode");

  return key;
}

const Nonempty = Schema.Trim.check(Schema.isMinLength(1));

const Server = Schema.Record(Schema.String, Schema.String.check(Schema.isPattern(/^[^\0]*$/))).check(keysAre(ServerVariable));

const Owner = Schema.Struct({
  email: Nonempty.check(Schema.isPattern(emailPattern)),
  password: Schema.RedactedFromValue(Schema.String.check(Schema.isMinLength(1))),
  name: Nonempty,
  organization: Nonempty,
});

export type Owner = typeof Owner.Type;

export function parsed<S extends Schema.ConstraintDecoder<unknown>>(schema: S, text: string, label: string, options?: SchemaAST.ParseOptions): S["Type"] {
  let document;

  try {
    document = JSON.parse(text);
  } catch {
    throw new OfficeError(`${label}: expected valid JSON (contents withheld)`);
  }

  const result = decode(schema, document, options);

  if (!result.ok) throw new OfficeError(`${label}: invalid fields (contents withheld)`);

  return result.value;
}

/** Portable sources belong to the office, never an absolute machine-specific path. */
export function source(office: Office, file: string): string {
  const path = resolve(office.dir, file);
  const within = relative(office.dir, path);

  if (isAbsolute(file) || within.startsWith("..")) throw new OfficeError("secret/config sources must be relative paths inside the office");

  return path;
}

/** What a host tool did: its status and standard output; a tool that couldn't start reads as status 1. */
type ToolRun = { status: number; stdout: string };

const runTool = Effect.fnUntraced(function* (command: string, args: readonly string[], { cwd, input }: { cwd?: string; input?: Redacted.Redacted<string> } = {}) {
  return yield* Effect.scoped(Effect.gen(function* () {
    const stdin = input === undefined ? "ignore" : Stream.make(new TextEncoder().encode(Redacted.value(input)));
    const child = yield* ChildProcess.make(command, args, { cwd, stdin, stderr: "ignore", detached: false });
    const [stdout, status] = yield* Effect.all([Stream.mkString(Stream.decodeText(child.stdout)), child.exitCode], { concurrency: "unbounded" });

    return { status: Number(status), stdout } satisfies ToolRun;
  })).pipe(Effect.catchTag("PlatformError", () => Effect.succeed({ status: 1, stdout: "" } satisfies ToolRun)));
});

export const requireTool = Effect.fn("secrets.requireTool")(function* (tool: string, args: readonly string[] = ["--version"]) {
  if ((yield* runTool(tool, args)).status !== 0) return yield* new OfficeError({ message: `install/enable ${tool} on the host first; see README.md prerequisites. No Node/npm runtime is needed` });
});

export function decrypt(office: Office, file: string, sops = requireOfficeTool(office, "sops"), identity = requireHostIdentity(office)): string {
  try {
    return execFileSync(sops, ["decrypt", "--output-type", "json", source(office, file)], {
      cwd: office.dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, SOPS_AGE_KEY_FILE: identity },
    });
  } catch {
    throw new OfficeError(`cannot decrypt ${file}. Supply an authorized age identity (SOPS_AGE_KEY_FILE or the standard SOPS age keys.txt). For a new host, send its PUBLIC recipient to an authorized host, add it to .sops.yaml, then run sops updatekeys ${file} there and sync the encrypted file. A new key alone cannot decrypt existing secrets`);
  }
}

/** Validate without returning any secret values to the caller. */
export function validateServerSecrets(office: Office, file: string, sops: string, identity: string): void {
  const values = parsed(Server, decrypt(office, file, sops, identity), file);

  if (Object.keys(values).some((key) => Object.hasOwn(office.opencode.managed?.envCommands ?? {}, key))) {
    throw new OfficeError(`${file}: a variable is also defined by opencode.env_commands (contents withheld)`);
  }
}

/** SOPS reads the plaintext on its stdin: with no file named, not /dev/stdin, which can't open the socket Bun gives a child (ENXIO). */
export const encrypt = Effect.fn("secrets.encrypt")(function* (office: Office, file: string, plaintext: Redacted.Redacted<string>) {
  const sops = yield* plain(() => requireOfficeTool(office, "sops"));
  const refused = new OfficeError({ message: `cannot encrypt ${file}; configure public age recipients in .sops.yaml first (contents withheld)` });
  const target = yield* plain(() => source(office, file)).pipe(Effect.mapError(() => refused));
  const encrypted = yield* runTool(sops, ["encrypt", "--filename-override", target, "--input-type", "json", "--output-type", "json"], { cwd: office.dir, input: plaintext });

  if (encrypted.status !== 0) return yield* refused;

  return encrypted.stdout;
});

/** Prove encryption AND local recovery before any owner account can be created. */
export const saveOwner = Effect.fn("secrets.saveOwner")(function* (office: Office, file: string, owner: Owner) {
  const encrypted = yield* encrypt(office, file, Redacted.make(JSON.stringify({ ...owner, password: Redacted.value(owner.password) })));
  const target = yield* plain(() => source(office, file));

  yield* plain(() => atomicWrite(target, encrypted));

  const recovered = yield* plain(() => parsed(Owner, decrypt(office, file), file));

  if (Redacted.value(recovered.password) !== Redacted.value(owner.password)) return yield* new OfficeError({ message: "encrypted owner recovery verification failed" });
});

export const ownerRecord = Effect.fn("secrets.ownerRecord")(function* (office: Office) {
  const file = office.secrets?.executor_owner;

  if (file === undefined) return yield* new OfficeError({ message: "no secrets.executor_owner source configured; run office setup" });

  return yield* plain(() => parsed(Owner, decrypt(office, file), file));
});

/** Whether `path` exists, as existsSync answers: an error reading it reads as no. */
const exists = (path: string) => Effect.gen(function* () {
  return yield* (yield* FileSystem.FileSystem).exists(path);
}).pipe(Effect.orElseSucceed(() => false));

/** Explicit consent only; never replace an identity or amend existing recipients. */
export const initializeIdentity = Effect.fn("secrets.initializeIdentity")(function* (office: Office) {
  const fs = yield* FileSystem.FileSystem;
  const keygen = yield* plain(() => requireOfficeTool(office, "age-keygen"));
  const key = yield* plain(() => requireHostIdentity(office));

  if (!(yield* exists(key))) {
    yield* fs.makeDirectory(dirname(key), { recursive: true, mode: 0o700 }).pipe(Effect.mapError(error => new OfficeError({ message: error.message })));
    const generated = yield* runTool(keygen, ["-o", key]);

    if (generated.status !== 0 || !(yield* fs.chmod(key, 0o600).pipe(Effect.as(true), Effect.orElseSucceed(() => false)))) return yield* new OfficeError({ message: "age identity generation failed; existing files were not replaced" });
  }

  const derived = yield* runTool(keygen, ["-y", key]);

  if (derived.status !== 0) return yield* new OfficeError({ message: "cannot derive a public recipient from the selected age identity (contents withheld)" });
  const recipient = derived.stdout.trim();

  yield* plain(() => say(`Public age recipient: ${recipient}`));

  const config = join(office.dir, ".sops.yaml");

  if (!(yield* exists(config))) {
    yield* plain(() => atomicWrite(config, `creation_rules:\n  - path_regex: secrets/.*\\.enc\\.(json|yaml)$\n    age: ${recipient}\n`, 0o644));
  } else {
    yield* plain(() => say("Existing .sops.yaml preserved. An authorized host must enroll this public recipient and run sops updatekeys on every selected encrypted file."));
  }
});

/** Decrypts the configured sources before any service changes, so a failure changes nothing. */
export const prepareSecrets = Effect.fn("secrets.prepareSecrets")(function* (office: Office, { allowMissingOwner = false }: { allowMissingOwner?: boolean } = {}) {
  const owner = office.secrets?.executor_owner;

  if (owner === undefined) return;

  if (!allowMissingOwner || (yield* exists(yield* plain(() => source(office, owner))))) yield* ownerRecord(office);
});
