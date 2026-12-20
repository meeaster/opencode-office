owner
cat >office.nix <<'NIX'
{ pkgs, ... }: {
  home = { username = "dev"; homeDirectory = "/home/dev"; stateVersion = "26.11"; };
  office.name = "personal";
  office.windows = {
    localAppData = "/home/dev/local";
    installs.demo = {
      kind = "executable";
      source = pkgs.writeText "demo.exe" "release-one";
      version = "1";
      target = { root = "local"; path = "Programs/Demo/demo.exe"; };
    };
    installs.files = {
      kind = "sync";
      source = ./files;
      target = { root = "local"; path = "Tools/files"; };
    };
  };
}
NIX
mkdir files "$HOME/local"
echo selected >files/data
commit windows
if build >err 2>&1; then fail "accepted disabled Windows"; fi
grep -F 'office.windows.installs requires office.windows.enable' err
sed -i '/office.windows = {/a\    enable = true;' office.nix
sed -i 's|Programs/Demo|../Demo|' office.nix
if build >err 2>&1; then fail "accepted traversal"; fi
grep -F 'demo.target.path' err
sed -i 's|../Demo|Programs/Demo|' office.nix
sed -i '/version = "1";/a\      adapter = "rune";' office.nix
if build >err 2>&1; then fail "accepted Rune executable"; fi
grep -F 'invalid version, target or adapter for executable' err
sed -i '/adapter = "rune";/d' office.nix
commit enabled
activate
cmp files/data "$HOME/local/Tools/files/data"
exe="$HOME/local/Programs/Demo/demo.exe"
office up --upgrade
test ! -e "$exe"
office status | jq -e '.providers.windows | .demo.state == "unavailable" and .files.state == "current"'
office check
pass "invalid Windows declarations refused; mounted sync works while non-WSL executable skips cleanly"

# Simulate only host availability and Windows sharing violations. Run the real CLI and provider.
cat >host.ts <<'JS'
import run from "/src/nix/helper/commands/windows.ts"
import { host } from "/src/nix/helper/windows-host.ts"
await run(await Bun.file(process.env.OFFICE_MANIFEST).json(), Bun.argv.slice(2), {
  ...host, available:true, locked: () => !!process.env.LOCKED
})
JS
cat >provider <<'SH'
#!/usr/bin/env bash
exec bun --no-install "$HOME/office-config/host.ts" "$@"
SH
chmod +x provider
jq --arg p "$PWD/provider" '.lifecycle.windows = $p' "$MANIFEST" >fixture
export OFFICE_MANIFEST="$PWD/fixture"
office up
test ! -e "$exe"
office status | jq -e '.providers.windows.demo.state == "missing"'
if office check; then fail "passed missing executable"; fi
mkdir -p "$(dirname "$exe")"
echo unmanaged >"$exe"
if office up --upgrade; then fail "overwrote unmanaged executable"; fi
grep -Fx unmanaged "$exe"
rm "$exe"
office up --upgrade
test "$(cat "$exe")" = release-one
echo release-two >second
jq --arg p "$PWD/second" '.windows.installs.demo |= (.source = $p | .version = "2")' fixture >next
mv next fixture
export LOCKED=1
office up --upgrade
test "$(cat "$exe")" = release-one
office status | jq -e '.providers.windows.demo.state == "held"'
if office check; then fail "passed held upgrade"; fi
unset LOCKED
office status | jq -e '.providers.windows.demo.state == "drift"'
office up --upgrade
cmp second "$exe"
office check
office status | jq -e '.providers.windows.demo | .state == "current" and .selected == "2"'
pass "simulated lock preserves running executable until explicit retry"
echo edited >"$HOME/local/Tools/files/data"
office status | jq -e '.providers.windows.files.state == "drift"'
if office check; then fail "passed sync drift"; fi
unset OFFICE_MANIFEST
sed -i '/installs.files = {/,/^    };/d' office.nix
activate
test ! -e "$HOME/local/Tools/files"
cmp second "$exe"
pass "withdrawal cleans owned sync directory and leaves executable installed"
