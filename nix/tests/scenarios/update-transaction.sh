owner
jq '.tools.uv = .tools.opencode | .tools.uv.systems["x86_64-linux"].url = "https://github.com/astral-sh/uv/releases/download/2.5.1/uv-x86_64-unknown-linux-musl.tar.gz" |
  .tools["agent-desktop-windows"] = .tools.opencode |
  .tools["agent-desktop-windows"].systems["x86_64-linux"].url = "https://github.com/vercel-labs/agent-desktop/releases/download/v2.5.1/agent-desktop-v2.5.1-x86_64-pc-windows-msvc.tar.gz"' "$TESTS/fixtures/n3/new.json" >tools.lock.json
sed -i 's|modules = \[ ./office.nix \];|modules = [ ./office.nix ./update.nix ]; extraSpecialArgs.fixtureVersion = null;|
  /homeConfigurations =/i\      expected = import ./expected.nix { inherit office; profile = profiles.personal; };' flake.nix
# Evaluate admission expectations together. Each updater build still evaluates
# its own staged lock and must produce exactly the independently predicted path.
cat >expected.nix <<'NIX'
{ office, profile }:
builtins.listToAttrs (map (version: {
  name = version;
  value = (office.lib.mkOffice (profile // {
    extraSpecialArgs.fixtureVersion = version;
  })).activationPackage.outPath;
}) (builtins.genList (i: "2.5.${toString (i + 2)}") 8))
NIX
cat >update.nix <<'NIX'
{ lib, pkgs, fixtureVersion, ... }:
let
  pin = if fixtureVersion == null then (builtins.fromJSON (builtins.readFile ./tools.lock.json)).tools.opencode
    else { version = fixtureVersion; };
  tool = (pkgs.writeShellScriptBin "fixture" "echo ${pin.version}") // { inherit (pin) version; };
in {
  office.tools.opencode = { package = tool; bins = [ "fixture" ]; floors.fixture = "2.5.0"; };
  office.manifest.tools.opencode = { source = lib.mkForce "upstream"; recipe = lib.mkForce "opencode"; };
  office.manifest.tools.uv = { source = "upstream"; recipe = "uv"; version = "2.5.1"; floors = {}; bins = {}; };
  # Stand in for WSL interop. The held launcher must also pass before activation.
  office.manifest.tools.agent-desktop-windows = {
    source = "upstream"; recipe = "agent-desktop-windows"; version = "2.5.1"; hold = "2.5.1"; floors = {};
    bins.agent-desktop = "${pkgs.writeShellScript "agent-desktop" ''
      test "$1" = --version || exit 1
      echo call >>"$HOME/desktop-calls"
      # Simulated WSL interop failures: the first N calls of an update fail.
      if test -e "$HOME/desktop-failures" && test "$(wc -l <"$HOME/desktop-calls")" -le "$(cat "$HOME/desktop-failures")"; then exit 1; fi
      if test -e "$HOME/wrong-version"; then echo "agent-desktop 2.5.10"; else echo "agent-desktop 2.5.1"; fi
    ''}";
  };
  office.update = {
    directory = "/home/dev/office-config";
    admitCommand = [ "/home/dev/admit" ];
    preflightCommand = [ "/home/dev/preflight" ];
  };
  home.activation.inject = lib.hm.dag.entryAfter [ "linkGeneration" ] ''
    if [[ -e /home/dev/edit-on-switch && ${pin.version} != 2.5.1 ]]; then
      echo concurrent >>/home/dev/office-config/flake.lock
    fi
    if [[ -e /home/dev/fail-all || (-e /home/dev/fail-activation && ${pin.version} != 2.5.1) ]]; then exit 17; fi
  '';
}
NIX
cat >"$HOME/admit" <<'SH'
#!/bin/sh
set -eu
test "$2" = --json
test "$1" != "$HOME/office-config"
test -e "${1%#personal}/flake.lock"
test ! -e "$HOME/block"
if test -f "$HOME/fail-build"; then out=fixture; else
  out=$(jq -er --slurpfile paths "$HOME/expected.json" '$paths[0][.tools.opencode.version]' "${1%#personal}/tools.lock.json")
fi
echo '{"ok":true,"tools":{"uv":{"status":"admitted"},"agent-desktop-windows":{"status":"held"},"opencode":{"status":"admitted","reason":"fixture"}}}' | jq --arg out "$out" '.paths=[{path:"profile personal",evidence:{outPath:$out}}]'
SH
cat >"$HOME/preflight" <<'SH'
#!/bin/sh
set -eu
test -x "$1/activate"
test ! -e "$HOME/fail-preflight"
if test -e "$HOME/change"; then echo owner >>"$HOME/office-config/flake.lock"; fi
SH
chmod +x "$HOME"/{admit,preflight}
# The executable is a version-printing fixture. No packaged release is fetched.
cat >"$HOME/run.ts" <<'TS'
import { github } from "/src/nix/helper/update-discovery.ts"
import update from "/src/nix/helper/commands/update.ts"
const m = await Bun.file(process.env.MANIFEST!).json()
// Fixture selection stands in for the upstream module. The candidate manifest
// supplies the same selection via the fixture module below.
const version = process.argv[2]
const file = "opencode-linux-x64.tar.gz"
const server = Bun.serve({ hostname:"127.0.0.1", port:0, fetch:() => new Response(null,{status:504}) })
try {
await update(m, [], async url => url.includes("astral-sh/uv") ? github(server.url.href) : [{
  tag_name: `v${version}`, draft: false, prerelease: false, published_at: "2020-01-01T00:00:00Z",
  assets: [{ name: file, created_at: "2020-01-01T00:00:00Z", digest: `sha256:${"a".repeat(64)}`,
    browser_download_url: `https://github.com/anomalyco/opencode/releases/download/v${version}/${file}` }],
}])
} finally { server.stop() }
TS
touch unrelated staged
commit fixture
nix eval --offline --no-update-lock-file --json .#expected >"$HOME/expected.json"
activate
state=$HOME/.local/state/office/personal/updates
test ! -e "$HOME/.config/systemd/user/office-personal-job-office-update.timer"
pass "manual mode has no timer"
echo owner >unrelated
echo staged >staged
git add staged
entry=$(git ls-files -s staged)
reject() {
  local status=$1 phase=$2
  if bun "$HOME/run.ts" 2.5.2 >"$HOME/error" 2>&1; then fail "accepted $status"; fi
  tail -20 "$HOME/error"
  jq -e --arg status "$status" --arg phase "$phase" '.status == $status and .phase == $phase' "$state/last.json"
  test "$(fixture)" = 2.5.1
  git diff --exit-code HEAD -- tools.lock.json
  test "$(git ls-files -s staged)" = "$entry"
}
echo dirty >>flake.lock
reject conflict baseline
git restore flake.lock
touch "$HOME/block"
reject blocked admission
rm "$HOME/block"
touch "$HOME/fail-build"
echo 'throw "intentional build failure"' >>update.nix
reject failed build
git restore update.nix
rm "$HOME/fail-build"
calls() { test "$(wc -l <"$HOME/desktop-calls")" -eq "$1"; rm "$HOME/desktop-calls"; }
rm -f "$HOME/desktop-calls"
touch "$HOME/wrong-version"
reject failed preflight
grep -F 'unexpected Windows Agent Desktop version' "$HOME/error"
calls 1
rm "$HOME/wrong-version"
pass "simulated Windows version mismatch fails before activation, without a retry"
echo 3 >"$HOME/desktop-failures"
reject failed preflight
grep -E 'failed: .*agent-desktop' "$HOME/error"
calls 3
rm "$HOME/desktop-failures"
pass "three simulated interop failures refuse"
touch "$HOME/fail-preflight"
reject failed preflight
rm "$HOME/fail-preflight"
touch "$HOME/change"
reject conflict preflight
grep -Fx owner flake.lock
git restore flake.lock
rm "$HOME/change"
touch "$HOME/fail-activation"
reject 'failed, rolled back' activation
rm "$HOME/fail-activation"
touch "$HOME/edit-on-switch"
reject 'conflict, rolled back' persistence
grep -Fx concurrent flake.lock
git restore flake.lock
rm "$HOME/edit-on-switch"
pass "dirty lock, refused admission, build, preflight, concurrent edit and failed activation"
rm "$HOME/desktop-calls"
echo 1 >"$HOME/desktop-failures"
for i in {2..8}; do
  bun "$HOME/run.ts" "2.5.$i"
  if ((i == 2)); then
    calls 2
    rm "$HOME/desktop-failures"
    pass "one simulated interop failure is retried and the update passes"
  fi
  jq -e '.outcomes["pin uv"]=="retry: publisher metadata: HTTP 504" and .outcomes["pin opencode"]=="updated"' "$state/last.json"
  jq -e '.tools.uv.version=="2.5.1"' tools.lock.json
  test "$(fixture)" = "2.5.$i"
  test "$(git diff-tree --no-commit-id --name-only -r HEAD)" = tools.lock.json
  test "$(git ls-files -s staged)" = "$entry"
  grep -Fx owner unrelated
  eval "gen$i=$(realpath "$(jq -r '.[-1]' "$state/history.json")/candidate")"
done
pass "seven switches, pin-only commits, staged and dirty files preserved"
jq -e 'length == 5' "$state/history.json"
test "$(find "$state" -name candidate -type l | wc -l)" -eq 5
for old in "$gen2" "$gen3"; do
  if nix-store --query --roots "$old" | grep -F '/profiles/home-manager-'; then fail "expired HM root"; fi
done
for profile in "$HOME/.local/state/nix/profiles/home-manager" /nix/var/nix/profiles/per-user/dev/home-manager "$HOME/.nix-profile"; do
  if [[ -L $profile ]]; then nix-env --profile "$profile" --delete-generations old; fi
done
nix-store --delete "$gen2" "$gen3"
nix-store --gc --max-freed 1
for gen in "$gen4" "$gen5" "$gen6" "$gen7" "$gen8"; do
  test -x "$gen/activate"
  nix-store --query --roots "$gen" | grep -F "$state/"
done
pass "GC removes two obsolete generations and leaves five rooted"
mkdir "$HOME/reviewed"
export PREVIOUS_STAGE=$HOME/candidate
cp -R "$(jq -r '.[-2]' "$state/history.json")/source" "$PREVIOUS_STAGE"
cat >"$HOME/review.ts" <<'TS'
import { withUpdateLock, switchReviewed } from "/src/nix/helper/commands/update.ts"
import { strict as assert } from "node:assert"
const m = await Bun.file(process.env.MANIFEST!).json()
const probe = () => Bun.spawnSync(["fixture"]).stdout.toString().trim()
await withUpdateLock(m, async () => {
  await assert.rejects(withUpdateLock(m,async () => {}), /already running/)
  await assert.rejects(switchReviewed(m,process.env.PREVIOUS_STAGE!,process.env.HOME+"/reviewed",[],async () => {
    assert.equal(probe(),"2.5.7")
    throw Error("forced health refusal")
  }), /forced health refusal/)
  assert.equal(probe(),"2.5.8")
})
TS
bun "$HOME/review.ts"
test ! -e "$state/transaction.json"
pass "reviewed switch holds transaction lock and restores the previous generation on health refusal"
touch "$HOME/fail-all"
if bun "$HOME/run.ts" 2.5.9; then fail rollback; fi
office status | jq -e '.updates.last.status == "rollback failed" and .updates.recoveryRequired'
dir=$(jq -er .dir "$state/transaction.json")
test -x "$dir/previous/activate"
test -x "$dir/candidate/activate"
if office update --check; then fail interrupted; fi
pass "rollback failure keeps both roots and blocks further updates"
