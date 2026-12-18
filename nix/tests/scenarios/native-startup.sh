owner
cp "$TESTS/fixtures/n3/new.json" tools.lock.json
sed -i '2i\
  office.toolsLock = ./tools.lock.json;\
  office.opencode = { enable = true; windowsDesktop = true; };\
  office.compose.enable = true;\
  office.update = { mode = "automatic"; directory = "/home/dev/config"; };' office.nix
commit startup
nix eval --offline --no-update-lock-file --json .#homeConfigurations.personal.config --apply 'c: {
  inherit (c.office.manifest) windowsDesktop;
  inherit (c.systemd.user.services) office-personal-compose;
  command = c.office.jobs.office-update.command;
  launcher = c.office.manifest.updateLauncher;
  update = c.systemd.user.services.office-personal-job-office-update.Service.ExecStart;
}' | jq -e '.windowsDesktop and (.command | contains("exec \"$OFFICE_CRON_COMMAND\" update --timer")) and
  ([.update] | flatten == ["%h/.local/share/office/update-job"]) and (.launcher | startswith("/nix/store/")) and
  (."office-personal-compose" | .Install.WantedBy == ["default.target"] and
   (.Unit.ConditionPathExists | endswith("/compose/enabled")) and ([.Service.ExecStart] | flatten | first | startswith("/nix/store/")))'
pass "evaluated boot unit, synchronous scheduled command and Windows opt-in"

mkdir bin
cat >bin/gh <<'SH'
#!/bin/sh
echo "$*" >>"$HOME/lookups"
echo "fixture-token"
echo "private" >&2
test "$MODE" = signed
SH
chmod +x bin/gh
cat >auth.mjs <<'JS'
import { strict as assert } from "node:assert"
import { github } from "/src/nix/helper/update-discovery.ts"
import { metadata } from "/src/nix/helper/admission-packages.ts"
globalThis.fetch = async (url, options) => {
  const expected = url === "https://api.github.com/test" && process.env.MODE === "signed"
  assert.equal(new Headers(options.headers).get("authorization"), expected ? "Bearer fixture-token" : null)
  assert.equal(options.redirect, "error")
  return Response.json({})
}
await github("https://api.github.com/test")
await metadata("https://api.github.com/test")
await metadata("https://api.github.com.invalid/test")
await github("http://api.github.com/test")
JS
for mode in signed anonymous; do
  : >"$HOME/lookups"
  PATH="$PWD/bin:$PATH" MODE=$mode bun --no-install auth.mjs >output 2>&1
  test ! -s output
  test "$(cat "$HOME/lookups")" = 'auth token --hostname github.com'
done
pass "fixture gh: one lookup, anonymous fallback, no output or cross-origin credentials"

cat >startup.mjs <<'JS'
import { strict as assert } from "node:assert"
import ensure from "/src/nix/helper/commands/opencode-desktop.ts"
import compose from "/src/nix/helper/commands/compose.ts"
const stateDir = process.env.HOME + "/state"
const m = { stateDir, name:"fixture", dir:process.cwd(), machine:{claim:stateDir+"/machine"},
  windowsDesktop:true, tools:{opencode:{version:"2.5.1"}},
  policy:{minimumReleaseAgeHours:72,sources:{releases:["https://github.com/anomalyco/opencode/releases/download/"]}} }
await compose(m, ["boot"])
await compose(m, ["up"])
await assert.rejects(compose(m, ["boot"]), /no machine claim/)
await Bun.write(m.machine.claim, JSON.stringify(m))
await compose(m, ["boot"])
await compose(m, ["down"])
await Bun.file(m.machine.claim).delete()
await compose(m, ["boot"])
const name = "opencode-desktop-win-x64.exe"
const date = "2020-01-01T00:00:00Z"
const asset = { name, digest:"sha256:"+"a".repeat(64), created_at:date,
  browser_download_url:m.policy.sources.releases[0]+"v2.5.1/"+name }
const query = async url => {
  assert.equal(url,"https://api.github.com/repos/anomalyco/opencode/releases/tags/v2.5.1")
  return JSON.stringify({tag_name:"v2.5.1",published_at:date,draft:false,prerelease:false,assets:[asset]})
}
await ensure(m, [], () => "3.1.0", () => assert.fail("already installed"))
let installs = 0
const ps = script => {
  if (!script.includes("Start-Process")) return installs ? "2.5.1" : "x64"
  assert.ok(script.includes(asset.browser_download_url) && script.includes("a".repeat(64)))
  installs++
}
asset.created_at = new Date().toISOString()
await assert.rejects(ensure(m, [], ps, query), /younger/)
asset.created_at = date
asset.digest = "missing"
await assert.rejects(ensure(m, [], ps, query), /metadata mismatch/)
asset.digest = "sha256:"+"a".repeat(64)
await ensure(m, [], ps, query)
await ensure(m, [], ps, query)
assert.equal(installs, 1)
JS
bun --no-install startup.mjs
pass "Compose boot approval and down; simulated Windows registry, publisher age, digest and first install"
