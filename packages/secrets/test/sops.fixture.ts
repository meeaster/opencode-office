// An office whose applied SOPS and age are the host's (bin/test puts them on PATH), with this test
// worker's age identity in SOPS's standard place and a `.sops.yaml` naming it, as office setup writes.
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Schema } from "effect";
import { run } from "../../../test/support/effect.ts";
import { applyOfficeTools } from "../../../test/support/test-package.ts";
import { initializeIdentity } from "../store.ts";

/** The worker's age identity, in SOPS's standard place under the preload's XDG_CONFIG_HOME. */
export function identity(): string {
  return join(process.env.XDG_CONFIG_HOME ?? "", "sops/age/keys.txt");
}

/** The public recipient of a new age identity at `file`, or of the worker's, made once. */
export function recipient(file = identity()): string {
  if (!existsSync(file)) {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    Bun.spawnSync(["age-keygen", "-o", file], { stderr: "ignore" });
  }

  return Bun.spawnSync(["age-keygen", "-y", file]).stdout.toString().trim();
}

/** Writes `.sops.yaml` in `dir` with office setup's creation rule, to `to`. */
export function sopsConfig(dir: string, to = recipient()): void {
  writeFileSync(join(dir, ".sops.yaml"), `creation_rules:\n  - path_regex: secrets/.*\\.enc\\.(json|yaml)$\n    age: ${to}\n`);
}

/** Makes the host's SOPS and age the applied tools of the office `dir`, from a state folder beside it, and writes its `.sops.yaml` as office setup does. */
export async function applyHostSops(dir: string, name = "office-secrets-"): Promise<{ state: string; machineData: string }> {
  const state = mkdtempSync(join(tmpdir(), `${name}state-`));

  await applyOfficeTools(state, [], { real: true });
  mkdirSync(join(dir, ".office/runtime"), { recursive: true });
  writeFileSync(join(dir, ".office/runtime/tools.json"), JSON.stringify({ mode: "host", tools: join(state, "tools") }));
  recipient();
  await run(initializeIdentity(dir, identity(), "age-keygen"));

  return { state, machineData: join(state, "data/secrets") };
}

/** A new office folder, with its state beside it, whose applied tools are the host's SOPS and age. */
export async function sopsOffice(name = "office-secrets-"): Promise<{ dir: string; state: string; machineData: string }> {
  const dir = mkdtempSync(join(tmpdir(), name));

  return { dir, ...await applyHostSops(dir, name) };
}

const decodeSecrets = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Record(Schema.String, Schema.String)));

/** `sops decrypt` of `file` in `dir` with the worker's identity: its names and values. */
export function sopsDecrypt(dir: string, file: string) {
  const result = Bun.spawnSync(["sops", "decrypt", "--output-type", "json", file], { cwd: dir, env: { ...process.env, SOPS_AGE_KEY_FILE: identity() } });

  if (result.exitCode !== 0) {
    throw new Error(`sops decrypt ${file}: ${result.stderr.toString()}`);
  }

  return decodeSecrets(result.stdout.toString());
}
