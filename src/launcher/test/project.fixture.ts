import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Effect } from "effect";
import { run } from "../../../test/support/effect.ts";
import { graphOf, parseLock } from "../../project/graph.ts";
import { core, projectPolicy } from "../../project/policy.ts";
import { toolPath } from "../../tool.ts";

const cli = `
import { writeFileSync } from "node:fs";
import { peer } from "internal-peer";
writeFileSync(1, "import noise\\n");
if (process.argv.at(-1) === "hang") await new Promise(() => setInterval(() => {}, 1000));
export async function main({ dir, args }, verified) {
  if (args[0] === "verified") {
    writeFileSync(4, JSON.stringify(verified));
    return 0;
  }
  if (args[0] === "stream") console.log("live");
  else if (args[0] === "launcher") console.log((await import(${JSON.stringify(toolPath("src/tool.ts"))})).officeCommand());
  else if (args[0] === "large") writeFileSync(4, "x".repeat(262_144));
  else writeFileSync(4, JSON.stringify({ dir, args, cwd: process.cwd(), peer, env: process.env.OFFICE_ENV_PROBE }));
  return args[0] === "fail" ? 17 : 0;
}
`;

function put(path: string, text: string, mode = 0o644) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, { mode });
}

/** Where the launcher finds the office's Socket Firewall for a machine whose data folder is `data`. */
export const fixtureSfw = (data: string) => join(data, "office/host-tools/bin/sfw");

/**
 * A local frozen pnpm tree. The tool shims neither fetch nor run project code: Socket Firewall,
 * installed where office installs it in `data` (the caller's data folder by default), runs what it is
 * given, and the mise shim installs nothing and answers with the pnpm shim for machine.mise.toml's line.
 */
export async function installedTree(parent: string, dir: string, data = process.env.XDG_DATA_HOME ?? join(parent, ".local/share")) {
  put(fixtureSfw(data), '#!/bin/sh\nexec "$@"\n', 0o755);
  put(join(dir, "machine.mise.toml"), '[tools]\npnpm = "12.29.0"\n');
  put(join(parent, "bin/mise"), `#!/bin/sh
case "$1 $3" in
  "--version "*) echo 2026.11.7 ;;
  "install "*) ;;
  "which --tool=pnpm@12.29.0") echo '${join(parent, "bin/pnpm")}' ;;
  *) exit 2 ;;
esac
`, 0o755);
  put(join(parent, "bin/pnpm"), `#!/bin/sh
case "$*" in
  *"config get minimumReleaseAge") echo 4320 ;;
  *"update --lockfile-only @office/core") echo updated > "${join(dir, "updated")}" ;;
  *"install --frozen-lockfile"|*"peers check") ;;
  *) exit 2 ;;
esac
`, 0o755);
  const policy = await run(projectPolicy(dir));
  const commit = "a".repeat(40);
  const repo = policy.git.get(core)?.repo;
  const deps = Object.entries(policy.dependencies).map(([name, specifier]) => ({
    name, specifier, version: name === core ? `git+${repo}#${commit}` : specifier,
  }));
  const peers = { effect: "4.2.1", "@effect/platform-bun": "4.2.1" };
  const lock = JSON.stringify({
    lockfileVersion: "9.0",
    importers: { ".": { dependencies: Object.fromEntries(deps.map(({ name, specifier, version }) => [name, { specifier, version }])) } },
    packages: Object.fromEntries(deps.map(({ name, version }) => [`${name}@${version}`, name === core
      ? { version: "1.0.0", resolution: { type: "git", repo, commit }, peerDependencies: peers }
      : { resolution: { integrity: "fixture" } }])),
    snapshots: Object.fromEntries(deps.map(({ name, version }) => [`${name}@${version}`, {}])),
  });
  put(join(dir, "pnpm-lock.yaml"), lock);
  put(join(dir, "node_modules/.pnpm/lock.yaml"), lock);
  const graph = await run(Effect.fromResult(parseLock(lock)));
  const targets = (await run(Effect.fromResult(graphOf(policy, graph)))).targets;
  for (const { name, version, folder } of targets.values()) {
    const config = name === core ? { officeLauncherProtocol: 1, exports: { "./cli": "./cli.ts" }, peerDependencies: peers } : {};
    put(join(folder, "package.json"), JSON.stringify({ name, version, ...config }));
    const link = join(dir, "node_modules", name);
    mkdirSync(dirname(link), { recursive: true });
    symlinkSync(folder, link);
  }
  const folder = targets.get(core)?.folder;
  if (!folder) {
    throw new Error("Fixture missing core");
  }
  put(join(folder, "cli.ts"), cli + `\nwriteFileSync(${JSON.stringify(join(dir, "imported"))}, "yes");\n`);
  put(join(folder, "../../internal-peer/index.js"), 'export const peer = "real";');
  return folder;
}
