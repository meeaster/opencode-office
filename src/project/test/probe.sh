#!/usr/bin/env bash
# Run from the checkout root with the screened bootstrap tools. bin/test intentionally hides pnpm.
set -euo pipefail
dir=$(mktemp -d "${TMPDIR:-/tmp}/office-installer.XXXXXXXX")
trap 'rm -rf "$dir"' EXIT
bun=$(mise which bun)
sfw=${SFW:-"${XDG_DATA_HOME:-$HOME/.local/share}/office/sfw/sfw"}
pnpm=$(mise which pnpm)
node=$(mise which node)
mkdir -p "$dir"/{home,repo/sub/pkg,project/packages/local}
export HOME="$dir/home" XDG_DATA_HOME="$dir/data" XDG_CONFIG_HOME="$dir/config" XDG_CACHE_HOME="$dir/cache" XDG_STATE_HOME="$dir/state"
export TMPDIR="$dir" PATH="$(dirname "$node"):/usr/bin:/bin" GIT_CONFIG_NOSYSTEM=1 GIT_ALLOW_PROTOCOL=file
export GIT_AUTHOR_NAME=Fixture GIT_AUTHOR_EMAIL=fixture@example.invalid GIT_COMMITTER_NAME=Fixture GIT_COMMITTER_EMAIL=fixture@example.invalid
git init -q -b main "$dir/repo"
echo '{"name":"@office/core","version":"1.0.0","officeLauncherProtocol":1,"peerDependencies":{"effect":"4.x","@effect/platform-bun":"4.x"}}' > "$dir/repo/package.json"
echo '{"name":"@other/tools","version":"1.0.0","peerDependencies":{"effect":"4.x","@office/core":"1.x"}}' > "$dir/repo/sub/pkg/package.json"
git -C "$dir/repo" add .
git -C "$dir/repo" commit -qm first
cp -r template/office/{pnpm-workspace.yaml,test} "$dir/project/"
echo '{"name":"local","version":"1.0.0","peerDependencies":{"effect":"4.x","@office/core":"1.x"}}' > "$dir/project/packages/local/package.json"
echo 'throw Error("owner code evaluated")' > "$dir/project/office.ts"

export pnpm sfw
"$bun" --no-install --no-env-file -e '
import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { installProject, verifyInstallation } from "./src/project/install.ts";
import { failureOf, run } from "./test/support/effect.ts";

const root = process.env.TMPDIR + "/project", repo = process.env.TMPDIR + "/repo";
const tools = { pnpm: process.env.pnpm, sfw: process.env.sfw };
const project = await Bun.file("template/office/package.json").json();
const url = `git+file://${repo}#main`;
project.name = "studio";
project.scripts.preinstall = "exit 1";
Object.assign(project.dependencies, { "@office/core": url, "@other/tools": url + "&path:/sub/pkg", local: "workspace:*" });
const bytes = JSON.stringify(project);
await Bun.write(root + "/package.json", bytes);
const commit = () => execFileSync("git", ["commit", "-aqm", "revision", "--allow-empty"], { cwd: repo });
const install = options => installProject(root, { tools, ...options });
const first = await run(install({ resolve: true }));
assert.deepEqual(await run(verifyInstallation(root)), first);
const lock = await Bun.file(root + "/pnpm-lock.yaml").text();
const manifest = await Bun.file(repo + "/package.json").json();
manifest.officeLauncherProtocol = 2;
await Bun.write(repo + "/package.json", JSON.stringify(manifest));
commit();
assert.deepEqual(await run(install({})), first);
const update = { update: ["@office/core"] };
assert.match((await failureOf(install(update))).message, /requires launcher protocol 2/);
assert.equal(await Bun.file(root + "/pnpm-lock.yaml").text(), lock);
assert.deepEqual(await run(verifyInstallation(root)), first);
manifest.officeLauncherProtocol = 1;
await Bun.write(repo + "/package.json", JSON.stringify(manifest));
commit();
const second = await run(install(update));
assert.notEqual(second.coreRevision, first.coreRevision);
assert.equal(second.collections.find(t => t.name === "@other/tools").commit, first.coreRevision);
assert.deepEqual(await run(verifyInstallation(root)), second);
assert.equal(await Bun.file(root + "/package.json").text(), bytes);
console.log("Verified frozen restore, candidate rejection and targeted Git update.");
'
