# Simulated systemd invocation and OpenCode API; real receipt, readiness and reconciliation.
mkdir -p bin state/approved .config/systemd/user
export PATH="$HOME/bin:$PATH"
cat >bin/systemctl <<'SH'
#!/bin/sh
test "$1 $2" = "--user show" || exit 1
echo "FragmentPath=$HOME/.config/systemd/user/$4
ActiveState=active
MainPID=42
InvocationID=held
NeedDaemonReload=no
LoadState=loaded"
SH
chmod +x bin/systemctl
echo held >.config/systemd/user/office-test-opencode.service
export UNIT
UNIT=$(nix-store --add .config/systemd/user/office-test-opencode.service)
ln -s "$UNIT" state/approved/
umask 077
echo fixture >password
touch old.json
ln -s "$HOME/old.json" opencode.json
cat >held.ts <<'TS'
import { strict as assert } from "node:assert"
import { down, records, reconcileServices } from "/src/nix/helper/lifecycle.ts"
import status from "/src/nix/helper/commands/status.ts"
const dir = process.cwd()
const stateDir = dir + "/state"
const unit = process.env.UNIT
const previous = { plugins: ["previous"], skills: [], mcp: [] }
const candidate = { plugins: ["added"], skills: ["skill"], mcp: ["tool"] }
let loaded = previous
const api = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(req) {
  const routes = {
    info: { pid: 42, version: "launch" },
    config: [{ type: "directory", path: dir }],
    plugin: { data: loaded.plugins.map(id => ({ id, state: { status: "active" } })) },
    skill: { data: loaded.skills.map(id => ({ id })) },
    mcp: { data: loaded.mcp.map(name => ({ name, status: { status: "connected" } })) },
  }
  return Response.json(routes[new URL(req.url).pathname.slice(5)])
} })
const launch = { url: api.url.origin, version: "launch", passwordFile: dir + "/password",
  configDir: dir, readinessTimeout: 0, expect: { ...previous, plugins: ["original"] } }
const m = { name: "test", dir, stateDir, tools: {}, lifecycle: {}, machine: { managing: true, claim: dir + "/claim" },
  services: { opencode: { unit, afterUpgrade: "hold" } }, opencode: { ...launch, expect: previous } }
await Bun.write(m.machine.claim, JSON.stringify({ name: m.name, dir, stateDir }))
const next = { ...m, opencode: { ...launch, version: "new", expect: candidate } }
async function snapshot(server) {
  const approvals = { opencode: { unit, server } }
  await Bun.write(stateDir + "/approved/receipt.json", JSON.stringify(approvals))
  return { approvals, active: { opencode: "held" }, scheduled: false }
}
const held = await snapshot(launch)
loaded = { ...candidate, skills: [], plugins: [] }
await assert.rejects(reconcileServices(next, held, false, []), /missing skills: skill; missing plugins: added/)
loaded = candidate
await reconcileServices(next, held, false, [])
assert.deepEqual(records(m).opencode.server, launch)
await status(next)
loaded = previous
await reconcileServices(m, held, true, [])
assert.deepEqual(records(m).opencode.server, launch)
const startup = { ...m.opencode, configSource: dir + "/old.json" }
const global = { ...next, opencode: { ...next.opencode, configSource: dir + "/new.json" } }
await assert.rejects(down(m, global), /changing projectConfig requires a restart/)
const pinned = await snapshot(startup)
await reconcileServices(global, pinned, false, [])
await assert.rejects(down({ ...m, opencode: startup }, next), /changing projectConfig requires a restart/)
api.stop()
TS
bun --no-install held.ts >status.json
jq -e '.running.problems == [] and .approved.opencode.server.expect.plugins == ["original"]' status.json
pass "held readiness follows watched contributions across rollback, pins startup config and guards mode changes"
