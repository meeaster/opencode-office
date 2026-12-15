import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Result, Schema } from "effect";
import { expectOfficeError, failureOf, run } from "../../../test/support/effect.ts";
import { git } from "../../../test/support/git.ts";
import type { GatheredPackage } from "../../gather.ts";
import { parseManifest } from "../../loader/sources/manifest-schema.ts";
import { loadOffice } from "../../office.ts";
import { OfficeConfig } from "../../schema.ts";
import { fingerprint } from "../inputs.ts";
import { packageDigest, stagePackages } from "../stage.ts";

let dir: string;
const file = (path: string) => join(dir, path);
function write(path: string, content: string | Uint8Array = path) {
  mkdirSync(dirname(file(path)), { recursive: true });
  writeFileSync(file(path), content);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "office-publication-"));
  git(["init", "-q"], dir);
  write("office.ts");
  write("package.json", "{}");
  write("packages/example/package.json", "{}");
  write("packages/example/office.ts");
  write(".gitignore", "*.ignored\nnode_modules/\n");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

test("the authoring fingerprint covers tracked and new paths, bytes and mode, independent of index state", async () => {
  const inputs = ["office.ts", "packages.ts", "config/deep/helper.ts", "package.json", "pnpm-workspace.yaml", "pnpm-lock.yaml", "tsconfig.worker.json",
    "test/worker/package.json", "packages/example/package.json", "packages/example/office.ts", "packages/example/assets/file.ignored"];
  const workspace = "packages: [test/worker]\nautoInstallPeers: false\nstrictPeerDependencies: true\nblockExoticSubdeps: true\nminimumReleaseAge: 4320\n";
  const original = (path: string) => path === "pnpm-workspace.yaml" ? workspace : path;
  for (const path of inputs) {
    write(path, original(path));
  }
  git(["add", "-f", "--", "packages/example/assets/file.ignored"], dir);
  const hash = () => run(fingerprint(dir));
  const baseline = await hash();

  expect(baseline).toMatch(/^[0-9a-f]{64}$/);
  git(["add", "."], dir);
  for (const path of ["node_modules/core/index.ts", "packages/example/node_modules/demo/index.ts", "packages/example/temp.ignored", "config/temp.ignored",
    "packages/example/target/build", ".office/runtime/settings.json", "office.lock", "skills.lock", "other.ts", "test/other/ignored.ts"]) {
    write(path, original(path));
  }
  expect(await hash()).toBe(baseline);
  for (const path of inputs) {
    write(path, original(path) + "\n# changed");
    expect(await hash()).not.toBe(baseline);
    write(path, original(path));
  }
  const script = "packages/example/job.sh";
  write(script);
  const added = await hash();
  expect(added).not.toBe(baseline);
  chmodSync(file(script), 0o755);
  const executable = await hash();
  expect(executable).not.toBe(added);
  renameSync(file(script), file("packages/example/renamed.sh"));
  expect(await hash()).not.toBe(executable);
  rmSync(file("packages/example/renamed.sh"));
  expect(await hash()).toBe(baseline);
});

test("authoring inputs refuse redirected roots, helpers and assets even over tracked subtrees", async () => {
  write("config/helper.ts");
  git(["add", "."], dir);
  renameSync(file("config"), file("other"));
  symlinkSync("other", file("config"));
  expectOfficeError(await failureOf(fingerprint(dir)), "config");
  rmSync(file("config"));
  symlinkSync("../../office.ts", file("packages/example/link"));
  expectOfficeError(await failureOf(fingerprint(dir)), "example/link");
  rmSync(file("packages/example/link"));
  symlinkSync(".", file("root"));
  expectOfficeError(await failureOf(fingerprint(file("root"))), "redirect");
});

function item(name = "demo", path = "packages/example", kind: GatheredPackage["kind"] = "local"): GatheredPackage {
  return {
    entry: { name, settings: {}, source: undefined }, source: kind === "local" ? { kind: "workspace", collection: "@test/local", dir: file(path) } : { kind: "git", collection: "@test/remote", dir: file(path), commit: "a".repeat(40) }, kind, dir: file(path),
    manifest: Result.getOrThrow(parseManifest("demo", {})), settings: {}, integrations: [], active: [],
    claims: { required: [], provided: [], tasks: [] }, system: undefined,
  };
}

const office = () => run(loadOffice(dir, Schema.decodeUnknownSync(OfficeConfig)({ name: "studio" })));
const stage = () => mkdtempSync(file("stage-"));

test("real independent copies retain runtime assets and modes; a receipt detects changed or extra files", async () => {
  const assets = ["gui/dist/panel.cjs", "widget/package.json", "app/src/main.rs", "scripts/job.sh", "skills/a/SKILL.md", "seed/.hidden"];
  const omitted = ["test/unit.ts", "gui/src/index.ts", "app/target/output", "node_modules/peer/x", "temp.ignored", ".source.json"];
  for (const path of [...assets, ...omitted]) {
    write(`packages/example/${path}`);
  }
  chmodSync(file("packages/example/scripts/job.sh"), 0o751);
  const bytes = new Uint8Array([0, 255, 0, 192]);
  write("node_modules/core/packages/second/asset.bin", bytes);
  const packages = [item(), item("second", "node_modules/core/packages/second", "remote")];
  const loaded = await office();
  const staging = stage();
  const [local, remote] = await run(stagePackages(loaded, packages, staging));

  expect(local.id).toBe("demo");
  expect(local.folder).toBe(join(staging, "packages/demo"));
  expect(local.root).toBe(file(".office/packages/demo"));
  expect(existsSync(local.root)).toBe(false);
  expect(lstatSync(local.folder).isDirectory()).toBe(true);
  expect(lstatSync(join(local.folder, "scripts/job.sh")).mode & 0o777).toBe(0o751);
  for (const path of assets) {
    expect(readFileSync(join(local.folder, path), "utf8")).toBe("packages/example/" + path);
  }
  for (const path of omitted) {
    expect(existsSync(join(local.folder, path))).toBe(false);
  }
  expect([...readFileSync(join(remote.folder, "asset.bin"))]).toEqual([...bytes]);
  expect(await run(packageDigest(local.folder))).toBe(local.digest);
  expect(await run(packageDigest(remote.folder))).toBe(remote.digest);
  write("packages/example/test/unit.ts", "changed");
  const [changed] = await run(stagePackages(loaded, packages, stage()));
  expect(changed.sourceDigest).not.toBe(local.sourceDigest);
  expect(changed.digest).toBe(local.digest);
  chmodSync(join(local.folder, "scripts/job.sh"), 0o644);
  expect(await run(packageDigest(local.folder))).not.toBe(local.digest);
  expect(lstatSync(file("packages/example/scripts/job.sh")).mode & 0o777).toBe(0o751);
  writeFileSync(join(remote.folder, ".source.json"), "foreign");
  expect(await run(packageDigest(remote.folder))).not.toBe(remote.digest);
});

test("staging rejects redirected sources and destinations, unsafe ids and a reused candidate", async () => {
  const loaded = await office();
  const destination = stage();
  mkdirSync(file(".office/packages"), { recursive: true });
  expectOfficeError(await failureOf(stagePackages(loaded, [item()], file(".office/packages"))), "live package tree");
  symlinkSync(destination, file("redirect"));
  expectOfficeError(await failureOf(stagePackages(loaded, [item()], file("redirect"))), "redirect");
  expect(existsSync(join(destination, "packages"))).toBe(false);
  expectOfficeError(await failureOf(stagePackages(loaded, [item("../escape")], destination)), "invalid");
  expectOfficeError(await failureOf(stagePackages(loaded, [item(), item()], destination)), "duplicate");
  symlinkSync("../../office.ts", file("packages/example/asset"));
  expectOfficeError(await failureOf(stagePackages(loaded, [item()], stage())), "example/asset");
  rmSync(file("packages/example/asset"));
  chmodSync(file("packages/example/office.ts"), 0o4755);
  expectOfficeError(await failureOf(stagePackages(loaded, [item()], stage())), "special permissions");
  chmodSync(file("packages/example/office.ts"), 0o644);
  const [copy] = await run(stagePackages(loaded, [item()], destination));
  writeFileSync(join(copy.folder, "office.ts"), "foreign");
  expectOfficeError(await failureOf(stagePackages(loaded, [item()], destination)), "packages");
  expect(readFileSync(join(copy.folder, "office.ts"), "utf8")).toBe("foreign");
  symlinkSync(dir, join(copy.folder, "redirect"));
  expectOfficeError(await failureOf(packageDigest(copy.folder)), "redirect");
});
