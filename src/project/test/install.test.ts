import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expectOfficeError, failureOf, run } from "../../../test/support/effect.ts";
import { fixtureSfw, installedTree } from "../../launcher/test/project.fixture.ts";
import { discoverProject, installProject, verifyInstallation } from "../install.ts";
import { core, platform } from "../policy.ts";
import { receiptPath } from "../receipt.ts";

const created: Array<string> = [];
afterEach(() => {
  for (const path of created.splice(0)) {
    rmSync(path, { recursive: true, force: true });
  }
});

const spec = "git+https://example.org/office.git#main";
const workspace = `packages: ["packages/*"]
minimumReleaseAge: 4320
autoInstallPeers: false
strictPeerDependencies: true
blockExoticSubdeps: true
`;

function fixture() {
  const parent = mkdtempSync(join(tmpdir(), "installer-"));
  created.push(parent);
  const dir = join(parent, "studio");
  mkdirSync(dir);
  const tools = { pnpm: join(parent, "bin/pnpm"), sfw: fixtureSfw(join(parent, "data")) };
  const write = (name: string, text: string) => writeFileSync(join(dir, name), text);
  const read = (name: string) => readFileSync(join(dir, name), "utf8");
  const manifest = (source = spec) => write("package.json", JSON.stringify({
    name: "studio", private: true, office: { format: 1 },
    dependencies: { [core]: source, effect: "4.2.1", [platform]: "4.2.1" },
  }));
  manifest();
  write("pnpm-workspace.yaml", workspace);
  write("office.ts", 'throw Error("must not evaluate")');
  return { parent, dir, tools, write, read, manifest };
}

async function authorized() {
  const fixtureData = fixture();
  const { parent, dir, tools } = fixtureData;
  const folder = await installedTree(parent, dir, join(parent, "data"));
  const file = await run(receiptPath(dir));
  expect(existsSync(file)).toBe(false);
  created.push(file);
  const installed = await run(installProject(dir, { tools }));
  return { ...fixtureData, folder, installed };
}

test("discovery ignores unmarked manifests, never follows a marker link or walks above an explicit root", async () => {
  const { dir } = fixture();
  const nested = join(dir, "nested");
  mkdirSync(nested);
  symlinkSync(join(dir, "package.json"), join(nested, "package.json"));
  expect(await run(discoverProject(nested))).toBe(dir);
  expectOfficeError(await failureOf(discoverProject(nested, true)), "office.format");
  expectOfficeError(await failureOf(installProject(dir)), "pnpm-lock.yaml is required");
});

test("reject unsupported roles, credentials, substitutions, hooks and fractional hours before touching pnpm", async () => {
  const { dir, manifest, write, read } = fixture();
  for (const source of ["npm:other@1", "workspace:*", "github:owner/repo", "git+https://token:password@example.org/a#main", `${spec}&path:/pkg`]) {
    manifest(source);
    const failure = await failureOf(installProject(dir, { resolve: true }));
    expectOfficeError(failure, "credential-free Git URL");
    expect(failure.message).not.toContain("password");
  }
  // pnpm's version is machine.mise.toml's pnpm line alone.
  write("package.json", JSON.stringify({ ...JSON.parse(read("package.json")), packageManager: "pnpm@12.29.0" }));
  expectOfficeError(await failureOf(installProject(dir, { resolve: true })), "package.json: remove packageManager; the pnpm line in machine.mise.toml chooses pnpm");
  manifest();
  for (const yaml of [workspace.replace("4320", "61"), `${workspace}overrides: {effect: 4.1.0}`, workspace.replace("packages/*", "**")]) {
    write("pnpm-workspace.yaml", yaml);
    expectOfficeError(await failureOf(installProject(dir, { resolve: true })), "Unsupported pnpm-workspace.yaml");
  }
  write("pnpm-workspace.yaml", workspace);
  write(".pnpmfile.cjs", 'throw Error("hook ran")');
  expectOfficeError(await failureOf(installProject(dir, { resolve: true })), ".pnpmfile.cjs");
});

test("applied routes require the installed graph but tolerate edits to desired policy and broken owner code", async () => {
  const { dir, installed, write, folder } = await authorized();
  expect(installed.minimumReleaseAgeHours).toBe(72);
  write("package.json", "{");
  expectOfficeError(await failureOf(verifyInstallation(dir)), "invalid JSON");
  expect(await run(verifyInstallation(dir, installed))).toEqual(installed);
  expectOfficeError(await failureOf(verifyInstallation(dir, { graph: "different" })), "office sync");
  const file = join(folder, "package.json");
  writeFileSync(file, readFileSync(file, "utf8").replace('"officeLauncherProtocol":1', '"officeLauncherProtocol":2'));
  expectOfficeError(await failureOf(verifyInstallation(dir, installed)), "requires launcher protocol 2");
  expect(existsSync(join(dir, "imported"))).toBe(false);
});

test("a private copy of even the same Effect version invalidates the installed graph", async () => {
  const { dir, folder } = await authorized();
  const privatePeer = join(folder, "node_modules/effect");
  mkdirSync(privatePeer, { recursive: true });
  writeFileSync(join(privatePeer, "package.json"), '{"name":"effect","version":"4.2.1"}');
  expectOfficeError(await failureOf(verifyInstallation(dir)), "private effect");
});

test("a stale Git source fails before mutation; a failed restore revokes execution even with matching lock bytes", async () => {
  const { dir, tools, read, write, installed } = await authorized();
  const lock = read("pnpm-lock.yaml");
  write("pnpm-lock.yaml", lock.replace('"repo":"https://example.org', '"repo":"https://other.org'));
  expectOfficeError(await failureOf(installProject(dir, { tools })), "wrong Git origin");
  expect(await run(verifyInstallation(dir, installed))).toEqual(installed);
  write("pnpm-lock.yaml", lock);
  writeFileSync(tools.pnpm, readFileSync(tools.pnpm, "utf8").replace('"peers check") ;;', '"peers check") echo private-info >&2; exit 1 ;;'));
  const error = await failureOf(installProject(dir, { tools }));
  expectOfficeError(error, "Screened pnpm install failed");
  expect(error.message).not.toContain("private-info");
  expectOfficeError(await failureOf(verifyInstallation(dir, installed)), "office install --office");
});

test("targeted updates resolve only metadata and reject a rewritten manifest without revoking the old installation", async () => {
  const { dir, tools, read, installed } = await authorized();
  const policy = read("package.json");
  const lock = read("pnpm-lock.yaml");
  expectOfficeError(await failureOf(installProject(dir, { update: ["effect"], tools })), "not a floating root Git collection");
  const manager = readFileSync(tools.pnpm, "utf8").replace('case "$*" in', `case "$*" in
  *"update --lockfile-only @office/core")
    test "$1" = --dir && test -f "$2/pnpm-lock.yaml" && test ! -f "$2/office.ts" || exit 3
    echo >> "$2/package.json"
    ;;`);
  writeFileSync(tools.pnpm, manager);
  expectOfficeError(await failureOf(installProject(dir, { tools, update: [] })), "pnpm modified project policy");
  expect(read("package.json")).toBe(policy);
  expect(read("pnpm-lock.yaml")).toBe(lock);
  expect(await run(verifyInstallation(dir))).toEqual(installed);
});
