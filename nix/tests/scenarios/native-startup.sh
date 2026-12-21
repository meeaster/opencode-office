owner
cp "$TESTS/fixtures/n3/new.json" tools.lock.json
sed -i '2i\
  office.toolsLock = ./tools.lock.json;\
  office.windows.enable = true;\
  office.opencode = { enable = true; windowsDesktop = true; };\
  office.compose.enable = true;\
  office.update = { mode = "automatic"; directory = "/home/dev/config"; };' office.nix
commit startup
nix eval --offline --no-update-lock-file --json .#homeConfigurations.personal.config --apply 'c: {
  windowsDesktop = c.office.manifest.windows.installs.opencode.kind == "installer";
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
import { desktop } from "/src/nix/helper/windows-opencode.ts"
import compose from "/src/nix/helper/commands/compose.ts"
import windows from "/src/nix/helper/commands/windows.ts"
const stateDir = process.env.HOME + "/state"
const m = { stateDir, name:"fixture", dir:process.cwd(), machine:{claim:stateDir+"/machine"},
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
let observed = "3.1.0"
let installs = 0
const ps = script => {
  if (script.includes("DisplayVersion")) return observed
  if (script.includes("PROCESSOR_ARCHITECTURE")) return "x64"
  if (!script.includes("Start-Process")) return ""
  assert.ok(script.includes(asset.browser_download_url) && script.includes("a".repeat(64)))
  assert.ok(script.includes("Get-AuthenticodeSignature"))
  assert.ok(script.includes("-notin @('Anomaly Innovations, Inc', 'Anomaly Innovations, Inc.', 'Anomaly Innovations, Inc https://anoma.ly/')"))
  installs++
  observed = "2.5.1"
}
const ensure = (upgrade = true, shell = ps) =>
  desktop(m.policy, m.policy.sources.releases[0].slice(0,-1), "2.5.1", upgrade, shell, query)
assert.equal((await ensure(false)).state, "drift")
assert.equal((await ensure(true, s => s.includes("Get-Process") ? "held" : ps(s))).state, "held")
assert.equal(installs, 0)
observed = ""
await assert.rejects(desktop({...m.policy, sources:{releases:[]}}, m.policy.sources.releases[0].slice(0,-1),
  "2.5.1", true, ps, () => assert.fail("unapproved lookup")), /unapproved/)
assert.equal((await ensure(false)).state, "missing")
asset.created_at = new Date().toISOString()
await assert.rejects(ensure(), /younger/)
const run = tools => windows({ name:"fixture", policy:m.policy, tools, windows:{ appData:null, localAppData:null,
  installs:{ opencode:{ kind:"installer", version:"2.5.1", source:m.policy.sources.releases[0].slice(0,-1),
    target:{ root:"local", path:"Programs/OpenCode" } } } } }, ["up","--upgrade"], { available:true, ps })
const fetched = globalThis.fetch
globalThis.fetch = async url => new Response(await query(String(url)))
await assert.rejects(run({}), /younger/)
await assert.rejects(run({ opencode:{ minAgeHours:null } }), /younger/)
await assert.rejects(run({ opencode:{ minAgeHours:1 } }), /younger/)
assert.equal(installs, 0)
await run({ opencode:{ minAgeHours:0 } })
assert.equal(installs, 1)
globalThis.fetch = fetched
installs = 0
observed = ""
asset.created_at = date
asset.digest = "missing"
await assert.rejects(ensure(), /metadata mismatch/)
asset.digest = "sha256:"+"a".repeat(64)
await assert.rejects(ensure(true, s => s.includes("Start-Process") ? "" : ps(s)), /did not register/)
await ensure()
assert.equal((await ensure()).state, "current")
assert.equal(installs, 1)
JS
bun --no-install startup.mjs
pass "Compose boot approval and down; simulated Windows registry, publisher age, digest and first install"
