// SOPS runs only on the host. Plaintext travels over stdin/stdout, never command arguments.
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

import { Config, Effect, FileSystem, Option, Redacted, Schema, type SchemaAST, Stream } from "effect";
import { ChildProcess } from "effect/process";

import { atomicWrite } from "../../lib/atomic-write.ts";
import { plain } from "../../lib/plain.ts";
import { requireOfficeTool } from "../tools/host-tools.ts";
import { type Office, OfficeError } from "../../office.ts";
import { decode } from "../../parse.ts";
import { emailPattern, keysAre, ServerVariable } from "../../schema.ts";
import { say } from "../../report/index.ts";
import { machineFolders } from "../machine/paths.ts";

const identityFile = Effect.gen(function* () {
  const variable = (name: string) => Config.option(Config.String(name)).pipe(Effect.orDie, Effect.map(Option.getOrUndefined));
  const explicit = yield* variable("SOPS_AGE_KEY_FILE");

  if (explicit !== undefined) return explicit;

  return join((yield* variable("XDG_CONFIG_HOME")) ?? join((yield* machineFolders).home, ".config"), "sops/age/keys.txt");
});

const requireExternal = Effect.fnUntraced(function* (office: Office, path: string, label: string) {
  const location = relative(office.dir, resolve(path));

  if (!location.startsWith("..") && !isAbsolute(location)) return yield* new OfficeError({ message: `${label} must be outside the office repository, which is mounted into OpenCode` });
});

export const requireHostIdentity = Effect.fn("secrets.requireHostIdentity")(function* (office: Office) {
  const key = resolve(yield* identityFile);
  const withinState = relative(office.state, resolve(key));

  yield* requireExternal(office, key, "the age private identity");

  if (!withinState.startsWith("..") && !isAbsolute(withinState)) return yield* new OfficeError({ message: "the age private identity must be outside office runtime state; parts of that state are mounted into OpenCode" });

  return key;
});

const Nonempty = Schema.Trim.check(Schema.isMinLength(1));

const Server = Schema.Record(Schema.String, Schema.String.check(Schema.isPattern(/^[^\0]*$/))).check(keysAre(ServerVariable));

const Owner = Schema.Struct({
  email: Nonempty.check(Schema.isPattern(emailPattern)),
  password: Schema.RedactedFromValue(Schema.String.check(Schema.isMinLength(1))),
  name: Nonempty,
  organization: Nonempty,
});

export type Owner = typeof Owner.Type;

/** The JSON document `text` read with `schema`; a failure names `label` and withholds the contents. */
export function parsed<S extends Schema.ConstraintDecoder<unknown>>(schema: S, text: string | Redacted.Redacted<string>, label: string, options?: SchemaAST.ParseOptions): Effect.Effect<S["Type"], OfficeError> {
  return Effect.gen(function* () {
    const document: unknown = yield* Effect.try({ try: () => JSON.parse(Redacted.isRedacted(text) ? Redacted.value(text) : text), catch: () => new OfficeError({ message: `${label}: expected valid JSON (contents withheld)` }) });
    const result = decode(schema, document, options);

    if (!result.ok) return yield* new OfficeError({ message: `${label}: invalid fields (contents withheld)` });

    return result.value;
  });
}

/** Portable sources belong to the office, never an absolute machine-specific path. */
export const source = Effect.fn("secrets.source")(function* (office: Office, file: string) {
  const path = resolve(office.dir, file);
  const within = relative(office.dir, path);

  if (isAbsolute(file) || within.startsWith("..")) return yield* new OfficeError({ message: "secret/config sources must be relative paths inside the office" });

  return path;
});

/** What a host tool did: its status and standard output; a tool that couldn't start reads as status 1. */
type ToolRun = { status: number; stdout: string };

const runTool = Effect.fnUntraced(function* (command: string, args: readonly string[], { cwd, input, env }: { cwd?: string; input?: Redacted.Redacted<string>; env?: Record<string, string> } = {}) {
  return yield* Effect.scoped(Effect.gen(function* () {
    const stdin = input === undefined ? "ignore" : Stream.make(new TextEncoder().encode(Redacted.value(input)));
    const options = { cwd, stdin, stderr: "ignore", detached: false } satisfies ChildProcess.CommandOptions;
    const child = yield* (env === undefined ? ChildProcess.make(command, args, options) : ChildProcess.make(command, args, { ...options, env, extendEnv: true }));
    const [stdout, status] = yield* Effect.all([Stream.mkString(Stream.decodeText(child.stdout)), child.exitCode], { concurrency: "unbounded" });

    return { status: Number(status), stdout } satisfies ToolRun;
  })).pipe(Effect.catchTag("PlatformError", () => Effect.succeed({ status: 1, stdout: "" } satisfies ToolRun)));
});

export const requireTool = Effect.fn("secrets.requireTool")(function* (tool: string, args: readonly string[] = ["--version"]) {
  if ((yield* runTool(tool, args)).status !== 0) return yield* new OfficeError({ message: `install/enable ${tool} on the host first; see README.md prerequisites. No Node/npm runtime is needed` });
});

/** The decrypted JSON of `file`, with the office's sops and age identity unless given. */
export const decrypt = Effect.fn("secrets.decrypt")(function* (office: Office, file: string, tools: { sops: string; identity: string } | undefined = undefined) {
  const sops = tools?.sops ?? (yield* requireOfficeTool(office, "sops"));
  const identity = tools?.identity ?? (yield* requireHostIdentity(office));
  const path = yield* source(office, file);
  const decrypted = yield* runTool(sops, ["decrypt", "--output-type", "json", path], { cwd: office.dir, env: { SOPS_AGE_KEY_FILE: identity } });

  if (decrypted.status !== 0) return yield* new OfficeError({ message: `cannot decrypt ${file}. Supply an authorized age identity (SOPS_AGE_KEY_FILE or the standard SOPS age keys.txt). For a new host, send its PUBLIC recipient to an authorized host, add it to .sops.yaml, then run sops updatekeys ${file} there and sync the encrypted file. A new key alone cannot decrypt existing secrets` });

  return Redacted.make(decrypted.stdout);
});

/** Validate without returning any secret values to the caller. */
export const validateServerSecrets = Effect.fn("secrets.validateServerSecrets")(function* (office: Office, file: string, sops: string, identity: string) {
  const values = yield* parsed(Server, yield* decrypt(office, file, { sops, identity }), file);

  if (Object.keys(values).some((key) => Object.hasOwn(office.opencode.managed?.envCommands ?? {}, key))) {
    return yield* new OfficeError({ message: `${file}: a variable is also defined by opencode.env_commands (contents withheld)` });
  }
});

/** SOPS reads the plaintext on its stdin: with no file named, not /dev/stdin, which can't open the socket Bun gives a child (ENXIO). */
export const encrypt = Effect.fn("secrets.encrypt")(function* (office: Office, file: string, plaintext: Redacted.Redacted<string>) {
  const sops = yield* requireOfficeTool(office, "sops");
  const refused = new OfficeError({ message: `cannot encrypt ${file}; configure public age recipients in .sops.yaml first (contents withheld)` });
  const target = yield* source(office, file).pipe(Effect.mapError(() => refused));
  const encrypted = yield* runTool(sops, ["encrypt", "--filename-override", target, "--input-type", "json", "--output-type", "json"], { cwd: office.dir, input: plaintext });

  if (encrypted.status !== 0) return yield* refused;

  return encrypted.stdout;
});

/** Prove encryption AND local recovery before any owner account can be created. */
export const saveOwner = Effect.fn("secrets.saveOwner")(function* (office: Office, file: string, owner: Owner) {
  const encrypted = yield* encrypt(office, file, Redacted.make(JSON.stringify({ ...owner, password: Redacted.value(owner.password) })));
  const target = yield* source(office, file);

  yield* plain(() => atomicWrite(target, encrypted));

  const recovered = yield* parsed(Owner, yield* decrypt(office, file), file);

  if (Redacted.value(recovered.password) !== Redacted.value(owner.password)) return yield* new OfficeError({ message: "encrypted owner recovery verification failed" });
});

export const ownerRecord = Effect.fn("secrets.ownerRecord")(function* (office: Office) {
  const file = office.secrets?.executor_owner;

  if (file === undefined) return yield* new OfficeError({ message: "no secrets.executor_owner source configured; run office setup" });

  return yield* parsed(Owner, yield* decrypt(office, file), file);
});

/** Whether `path` exists, as existsSync answers: an error reading it reads as no. */
const exists = (path: string) => Effect.gen(function* () {
  return yield* (yield* FileSystem.FileSystem).exists(path);
}).pipe(Effect.orElseSucceed(() => false));

/** Explicit consent only; never replace an identity or amend existing recipients. */
export const initializeIdentity = Effect.fn("secrets.initializeIdentity")(function* (office: Office) {
  const fs = yield* FileSystem.FileSystem;
  const keygen = yield* requireOfficeTool(office, "age-keygen");
  const key = yield* requireHostIdentity(office);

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

  if (!allowMissingOwner || (yield* exists(yield* source(office, owner)))) yield* ownerRecord(office);
});
