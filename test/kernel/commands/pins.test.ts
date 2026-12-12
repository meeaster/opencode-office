import { afterEach, expect, test } from "bun:test";
import { ConfigProvider, Effect } from "effect";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

import { bootstrap } from "../../../src/launcher/bootstrap.ts";
import { installedTree } from "../../../src/launcher/test/project.fixture.ts";
import { graphOf, parseLock } from "../../../src/project/graph.ts";
import { verifyInstallation } from "../../../src/project/install.ts";
import { core, projectPolicy } from "../../../src/project/policy.ts";
import { capturingLog, expectOfficeError, failureOf, run } from "../../support/effect.ts";
import { git } from "../../support/git.ts";

const folders: Array<string> = [];
afterEach(() => {
  for (const parent of folders.splice(0)) {
    rmSync(parent, { recursive: true, force: true });
  }
});

async function project() {
  const parent = mkdtempSync(join(tmpdir(), "package-update-"));
  folders.push(parent);
  const root = join(parent, "studio");
  const repo = join(parent, "core");
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  const read = (file: string) => readFileSync(join(root, file), "utf8");
  const files = {
    "package.json": JSON.stringify({
      name: "studio", office: { format: 1 }, packageManager: "pnpm@12.28.0",
      dependencies: { [core]: `git+${pathToFileURL(repo)}#main`, effect: "4.2.1", "@effect/platform-bun": "4.2.1" },
    }, null, 2),
    "pnpm-workspace.yaml": "packages: ['packages/*']\nautoInstallPeers: false\nstrictPeerDependencies: true\nblockExoticSubdeps: true\nminimumReleaseAge: 4320\n",
    "office.ts": 'import "./config/team.ts"; throw Error("unfinished author edit");\n',
    "config/team.ts": 'await Bun.write(new URL("../evaluated", import.meta.url), "unexpected");\n',
    "office.lock": "# existing tool pins\n",
    "skills.lock": "# existing skill pins\n",
    ".office/runtime/settings.json": '{"packages":{"docs":{"edition":"previous"}}}\n',
    ".office/packages/docs/index.ts": 'export const edition = "previous";\n',
  };
  for (const [name, text] of Object.entries(files)) {
    write(name, text);
  }
  const unchanged = () => {
    for (const [name, text] of Object.entries(files)) {
      expect(read(name)).toBe(text);
    }
    expect(existsSync(join(root, "evaluated"))).toBe(false);
    expect(existsSync(join(root, "imported"))).toBe(false);
  };

  const lines: Array<string> = [];
  const provider = ConfigProvider.fromEnv({ env: {
    ...process.env, XDG_STATE_HOME: join(parent, "state"), OFFICE_MACHINE_DIR: join(parent, "machine"),
    PATH: `${join(parent, "bin")}:${process.env.PATH}`,
  } });
  const command = (...args: Array<string>) => capturingLog(bootstrap(args, root), lines).pipe(Effect.provideService(ConfigProvider.ConfigProvider, provider));
  const verify = (applied?: { graph: string }) => verifyInstallation(root, applied).pipe(Effect.provideService(ConfigProvider.ConfigProvider, provider));
  const previousFolder = await installedTree(parent, root);
  expect(await run(command("install"))).toBe(0);
  unchanged();
  const previous = await run(verify());
  const lock = read("pnpm-lock.yaml");

  git(["init", "--quiet", "--initial-branch", "main", repo]);
  writeFileSync(join(repo, "package.json"), readFileSync(join(previousFolder, "package.json")));
  git(["add", "package.json"], repo);
  git(["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--quiet", "-m", "candidate"], repo);
  const revision = git(["rev-parse", "HEAD"], repo);
  const candidate = lock.replaceAll(previous.coreRevision, revision);
  const policy = await run(projectPolicy(root));
  const parsed = await run(Effect.fromResult(parseLock(candidate)));
  const folder = (await run(Effect.fromResult(graphOf(policy, parsed)))).targets.get(core)?.folder;
  if (!folder) {
    throw new Error("Missing candidate core");
  }

  // bin/test hides pnpm. Supply its candidate lock and materialize that lock only on frozen restore.
  writeFileSync(join(parent, "bin/candidate"), candidate);
  writeFileSync(join(parent, "bin/target"), folder);
  writeFileSync(join(parent, "bin/pnpm"), `#!/bin/sh
set -eu
bin=$(dirname "$0")
case "$*" in
  --version) echo 12.28.0 ;;
  *"config get minimumReleaseAge") echo 4320 ;;
  *"update --lockfile-only @office/core") cp "$bin/candidate" "$2/pnpm-lock.yaml" ;;
  *"install --frozen-lockfile")
    cmp "$bin/candidate" "$2/pnpm-lock.yaml"
    target=$(cat "$bin/target")
    mkdir -p "$target"
    cp "$bin/../core/package.json" "$target/"
    ln -sfn "$target" "$2/node_modules/@office/core"
    cp "$2/pnpm-lock.yaml" "$2/node_modules/.pnpm/lock.yaml"
    ;;
  *"peers check") ;;
  *) exit 2 ;;
esac
`);
  return { repo, previous, lock, candidate, revision, read, unchanged, verify, update: command("packages", "update", core), lines };
}

test("packages update installs the requested Git commit without evaluating owner sources or applying the new graph", async () => {
  const p = await project();
  expect(await run(p.update)).toBe(0);
  expect(p.read("pnpm-lock.yaml")).toBe(p.candidate);
  expect((await run(p.verify())).coreRevision).toBe(p.revision);
  expectOfficeError(await failureOf(p.verify(p.previous)), "office sync");
  expect(p.lines.join("\n")).toContain(`${p.previous.coreRevision} → ${p.revision}`);
  expect(p.lines.join("\n")).toContain("office sync");
  p.unchanged();
});

test("an unreachable candidate Git object leaves the previous installation authorized and the owner's files intact", async () => {
  const p = await project();
  renameSync(p.repo, `${p.repo}-offline`);
  expectOfficeError(await failureOf(p.update), `at ${p.revision} (git fetch)`);
  expect(p.read("pnpm-lock.yaml")).toBe(p.lock);
  expect(await run(p.verify(p.previous))).toEqual(p.previous);
  p.unchanged();
});
