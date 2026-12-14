import { afterAll, beforeAll, expect, test } from "bun:test";
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import manifest from "../../../../package.json";
import { fakeRegistry } from "../../../../test/support/test-package.ts";
import { fixtureExecutable } from "../../../../test/support/compiled.fixture.ts";
import { installedTree } from "../../../launcher/test/project.fixture.ts";
import { toolPath } from "../../../tool.ts";
import { defaultPins } from "../../../versions.ts";

const parent = mkdtempSync(join(tmpdir(), "setup-compiled-"));
const root = join(parent, "studio");
const exe = join(parent, "office");
const log = join(parent, "operations");
const bin = join(parent, "bin");
const env = {
  HOME: parent, XDG_STATE_HOME: join(parent, "state"), OFFICE_MACHINE_DIR: join(parent, "machine"),
  PATH: `${bin}:/usr/bin:/bin`, GIT_ALLOW_PROTOCOL: "file", GIT_CONFIG_NOSYSTEM: "1",
  OFFICE_GITHUB_API_URL: "http://127.0.0.1:1",
  DOCKER_HOST: `unix://${parent}/no-docker.sock`,
};
const cli = (...args: Array<string>) => {
  const result = Bun.spawnSync([exe, ...args], { env, cwd: parent, stdin: "ignore" });
  return { status: result.exitCode, output: result.stdout.toString() + result.stderr.toString() };
};
const setup = () => cli("setup", "--office", root, "--install-deps", "--manage-machine", "--generate-age-key", "--owner-email", "demo@example.com");
const calls = () => readFileSync(log, "utf8").trim().split("\n");
const author = `
  import { Effect } from "effect";
  import { Office } from "@office/core";
  import { Standard } from "@office/core/standard";
  import { Probe } from "@office/core/probe";
  export default Office.define({ name: "studio" }, Effect.gen(function* () {
    yield* Standard();
    yield* Probe();
  }));
`;

beforeAll(async () => {
  await fixtureExecutable(exe);
  expect(cli("init", root).status).toBe(0);
  const core = await installedTree(parent, root);
  for (const name of ["effect", "@effect/platform-bun"]) {
    const peer = join(root, "node_modules", name);
    copyFileSync(toolPath(`node_modules/${name}/package.json`), join(peer, "package.json"));
    symlinkSync(toolPath(`node_modules/${name}/dist`), join(peer, "dist"));
  }
  symlinkSync(toolPath("node_modules/yaml"), join(root, "node_modules/yaml"));
  for (const name of ["src", "sdk", "packages"]) {
    cpSync(toolPath(name), join(core, name), { recursive: true });
  }
  writeFileSync(join(core, "package.json"), JSON.stringify({
    name: "@office/core", version: "1.0.0", officeLauncherProtocol: 1,
    exports: { ...manifest.exports, "./probe": "./probe/index.ts" },
    peerDependencies: manifest.peerDependencies,
  }));

  mkdirSync(join(core, "probe"));
  writeFileSync(join(core, "probe/index.ts"), `
    import { Effect, Schema } from "effect";
    import { Package, PackageError } from "@office/core/sdk";
    import { appendFileSync, existsSync } from "node:fs";
    export const Probe = Package.declare(import.meta.url, { id: "probe", description: "Resolution probe" }, Package.define({
      settings: Schema.Struct({}),
      requireResolved: ({ office, phase }) => Effect.gen(function* () {
        appendFileSync(${JSON.stringify(log)}, "package " + phase + "\\n");
        if (!existsSync(office.dir + "/ready")) return yield* new PackageError({ message: "pin the probe" });
      }),
    }));
  `);
  writeFileSync(join(root, "office.ts"), author);
  for (const tool of ["docker", "mise", "sops", "age", "age-keygen", "gh"]) {
    // The launcher's lookups of mise and of machine.mise.toml's pnpm and sfw, which installedTree provides, aren't setup's operations.
    const launcher = tool === "mise" ? `case "$1 $3" in
  "--version ") echo "${defaultPins.mise.version}"; exit 0 ;;
  "which --tool=pnpm@"*) echo '${join(parent, "bin/pnpm")}'; exit 0 ;;
  "which --tool=github:SocketDev/sfw-free@"*) echo '${join(parent, "machine/sfw/sfw")}'; exit 0 ;;
esac
` : "";
    writeFileSync(join(bin, tool), `#!/bin/sh
${launcher}echo "${tool} $*" >> "${log}"
${tool === "mise" ? fakeRegistry : ""}case "${tool} $*" in
  "docker info"|"docker compose version"|"docker buildx version") exit 0 ;;
  "mise --version"|"mise version") echo "${defaultPins.mise.version}" ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });
  }
}, 20_000);

afterAll(() => rmSync(parent, { recursive: true, force: true }));

test("compiled setup checks runtime and package pins before host installs, identity creation or publication", () => {
  const invalid = cli("setup", "--office", root, "--install-deps", "--owner-email", "invalid");
  expect(invalid.status).toBe(1);
  expect(existsSync(log)).toBe(false);
  const unpinned = setup();
  expect(unpinned.output).toContain("run office pin");
  expect(unpinned.status).toBe(1);
  expect(existsSync(log)).toBe(false);
  expect(cli("pin", "--office", root)).toMatchObject({ status: 0 });
  const unresolved = setup();
  expect(unresolved.output).toContain("pin the probe");
  expect(unresolved.status).toBe(1);
  expect(calls().filter(call => !["mise --version", "mise registry --json"].includes(call))).toEqual(["package sync"]);
  writeFileSync(join(root, "ready"), "");
  const failed = setup();
  expect(failed.status).toBe(1);
  expect(failed.output).toContain("mise didn't install");
  const operations = calls();
  const install = operations.findIndex(call => call.startsWith("mise install"));
  expect(operations.lastIndexOf("docker buildx version")).toBeGreaterThan(operations.lastIndexOf("package sync"));
  expect(install).toBeGreaterThan(operations.lastIndexOf("docker buildx version"));
  expect(operations.some(call => call.startsWith("age-keygen ") && !call.includes("--version"))).toBe(false);
  for (const path of [".sops.yaml", ".office/packages", ".office/runtime/settings.json"]) {
    expect(existsSync(join(root, path))).toBe(false);
  }
  expect(readFileSync(join(root, "office.ts"), "utf8")).toBe(author);
}, 20_000);
