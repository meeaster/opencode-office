import { workspaceSource } from "../../../test/support/package-source.ts";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ConfigProvider, Effect, Result, Schema } from "effect";
import type { GatheredPackage } from "../../../src/gather.ts";
import { parseManifest } from "../../../src/loader/sources/manifest-schema.ts";
import { loadOffice } from "../../../src/office.ts";
import { OfficeConfig } from "../../../src/schema.ts";
import { toolPath } from "../../../src/tool.ts";
import { recordPath } from "../../../src/typed-publication/record.ts";
import { packageDigest, stagePackages } from "../../../src/typed-publication/stage.ts";
import { run } from "../../../test/support/effect.ts";
import { generatedFile } from "../generated.ts";

let sandbox: string;
beforeEach(() => {
  sandbox = mkdtempSync(join(tmpdir(), "office-generated-reader-"));
});
afterEach(() => rmSync(sandbox, { recursive: true, force: true }));

function write(path: string, text: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, { mode: 0o600 });
}

const item = (name: string, dir: string, definition: unknown): GatheredPackage => ({
  entry: { name, settings: {}, source: undefined }, kind: name === "notes" ? "local" : "remote", dir, source: workspaceSource(dir),
  manifest: Result.getOrThrow(parseManifest(name, definition)), settings: {}, integrations: [], active: [],
  claims: { required: [], provided: [], tasks: [] }, system: undefined,
});

const sample = "sample:Zml4dHVyZQ==";
async function fixture() {
  const root = join(sandbox, "studio");
  const state = join(sandbox, "machine");
  const env = { HOME: sandbox, XDG_STATE_HOME: join(sandbox, "private"), PATH: dirname(process.execPath) };
  const office = await run(loadOffice(root, Schema.decodeUnknownSync(OfficeConfig)({ name: "studio", state })));
  const source = join(root, "node_modules/collection/packages/secrets");
  const modules = join(root, "node_modules");
  cpSync(toolPath("packages/secrets"), source, { recursive: true });
  mkdirSync(join(modules, "@office"));
  symlinkSync(toolPath("."), join(modules, "@office/core"));
  for (const name of ["effect", "@effect"]) {
    symlinkSync(toolPath(join("node_modules", name)), join(modules, name));
  }
  const owner = join(root, "packages/notes");
  write(join(owner, "office.ts"), "throw new Error('not an input to the reader')");
  write(join(root, "office.ts"), "throw new Error('not an input to the reader')");
  const staging = mkdtempSync(join(root, "stage-"));
  const packages = [item("secrets", source, {}), item("notes", owner, {
    secrets: { NOTES_KEY: { generate: "base64", bytes: 16 }, NOTES_MISSING: { generate: "hex", bytes: 16 } },
  })];
  const [staged] = await run(stagePackages(office, packages, staging));
  mkdirSync(dirname(staged.root), { recursive: true });
  renameSync(staged.folder, staged.root);
  expect(await run(packageDigest(staged.root))).toBe(staged.digest);
  const record = await run(recordPath(root).pipe(Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env }))));
  const applied = { format: 1, phase: "complete", root, identity: { name: office.name }, office: { state }, deliveries: { secrets: staged.digest } };
  write(record, JSON.stringify(applied));
  const generated = generatedFile(join(state, "data/secrets"), "notes");
  write(generated, `NOTES_KEY=${sample}\nNOTES_PROVIDED=stale\n`);
  write(join(root, "secrets/provided/notes.enc.json"), '{"NOTES_PROVIDED":"not a generated value"}');
  for (const path of [modules, owner, staging, join(root, "office.ts")]) {
    rmSync(path, { recursive: true });
  }

  const script = join(staged.root, "generated.js");
  function read(...args: Array<string>) {
    const child = Bun.spawnSync([script, ...args], { cwd: sandbox, env });
    return { status: child.exitCode, out: child.stdout.toString(), err: child.stderr.toString() };
  }
  function refused(...args: Array<string>) {
    const result = read(...args);
    expect(result.status).toBe(1);
    expect(result.out).toBe("");
    expect(result.err).toStartWith("Generated secret unavailable");
    expect(result.err).not.toContain(sample);
  }
  return { root, read, refused, record, applied, generated, binding: join(staged.root, "generated.json") };
}

test("the delivered executable reads only the requested generated value without the owner or installed dependencies", async () => {
  const { root, read, refused, binding } = await fixture();
  expect(read(root, "notes", "NOTES_KEY")).toEqual({ status: 0, out: sample, err: "" });
  expect(readFileSync(binding, "utf8")).not.toContain(sample);
  for (const variable of ["NOTES_PROVIDED", "NOTES_MISSING", "UNKNOWN", "../notes.env"]) {
    refused(root, "notes", variable);
  }
  refused(root, "../generated/notes", "NOTES_KEY");
  refused(root, "notes", "NOTES_KEY", "extra");
  write(binding, '{"machine":"changed","generated":[["notes","NOTES_PROVIDED"]]}');
  refused(root, "notes", "NOTES_PROVIDED");
  rmSync(binding);
  refused(root, "notes", "NOTES_KEY");
});

test("the helper requires a complete matching machine record, real root and private, unredirected files", async () => {
  const { root, refused, record, applied, generated } = await fixture();
  const reject = () => refused(root, "notes", "NOTES_KEY");
  symlinkSync(root, join(sandbox, "alias"));
  refused(join(sandbox, "alias"), "notes", "NOTES_KEY");
  for (const change of [{ root: sandbox }, { phase: "applying" }, { identity: { name: "other" } }, { office: { state: sandbox } }]) {
    write(record, JSON.stringify({ ...applied, ...change }));
    reject();
  }
  write(record, JSON.stringify(applied));
  chmodSync(generated, 0o644);
  reject();
  chmodSync(generated, 0o600);
  renameSync(generated, generated + ".saved");
  symlinkSync(generated + ".saved", generated);
  reject();
  rmSync(generated);
  renameSync(generated + ".saved", generated);
  renameSync(record, record + ".saved");
  symlinkSync(record + ".saved", record);
  reject();
  rmSync(record);
  reject();
});
