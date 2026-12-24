source /src/nix/modules/tools/admit.bash
owner
with_opencode
sed -i '$d' office.nix
cat >>office.nix <<'NIX'
  office.browser = { enable = true; systemChrome = false; };
  office.agent-desktop.enable = true;
  office.opencode.enable = true;
}
NIX
commit selected
activate
jq -e '.acquisitions.chromium.source=="nixpkgs" and .ownerInstalled.chrome==null' "$MANIFEST"
grep -E 'AGENT_BROWSER_EXECUTABLE_PATH.*/nix/store/[^ ]+-chromium-[^ ]+/bin/chromium' "$(command -v agent-browser)"
agent-browser --version
browse --version
if agent-desktop --version 2>"$HOME/absent"; then fail "unexpected Windows host"; fi
grep 'WSL interop' "$HOME/absent"
pass "browser tools and Windows interop diagnostic"
file "$(dirname "$(readlink -f "$(command -v agent-desktop)")")/../agent-desktop.exe" | grep 'PE32+'
# Stand in for the two WSL path conversions and the Windows MCP process.
mkdir "$HOME/mock"
cat >"$HOME/mock/wslpath" <<'SCRIPT'
#!/usr/bin/env bash
echo "$2"
SCRIPT
cat >"$HOME/mock/powershell" <<'SCRIPT'
#!/usr/bin/env bash
echo "$HOME/local"
SCRIPT
cat >"$HOME/mock/agent-desktop.exe" <<'SCRIPT'
#!/usr/bin/env bash
set -eu
[[ $1 == mcp && $WSLENV == AGENT_DESKTOP_HOME/w ]]
[[ $AGENT_DESKTOP_HOME == "$HOME/local/OpenCodeOffice/agent-desktop/$expected/state" ]]
[[ -d $(dirname "$AGENT_DESKTOP_HOME") && ! -e $AGENT_DESKTOP_HOME ]]
exec bash /src/nix/tests/fixtures/third-party/mcp.sh
SCRIPT
chmod +x "$HOME/mock/"*
sed 's@^ps=.*@ps=$HOME/mock/powershell@' /src/packages/agent-desktop/launch.sh >"$HOME/mock/launch"
launcher=$(readlink -f "$(command -v agent-desktop)")
# Simulate available interop only in a copy. A changed executable must fail
# before invoking PowerShell or starting the Windows process.
mkdir -p "$HOME/tamper/bin"
sed 's|/proc/sys/fs/binfmt_misc/WSLInterop|/dev/null|' "$launcher" >"$HOME/tamper/bin/agent-desktop"
echo 'changed PE' >"$HOME/tamper/agent-desktop.exe"
if bash "$HOME/tamper/bin/agent-desktop" --version 2>rejected; then fail "accepted changed PE"; fi
grep -F 'Agent Desktop executable does not match' rejected
export expected=$(printf '%s' "$HOME/office" | sha256sum | cut -c1-16)
grep -F " $expected " "$launcher"
PATH="$HOME/mock:$PATH" bash "$HOME/mock/launch" "$HOME/mock/agent-desktop.exe" "$expected" mcp \
  <<<'{"id":1,"method":"tools/list"}' | jq -e '.result.tools[0].name == "tick"'
pass "Agent Desktop launcher forwards office-specific Windows state and stdio"
# The container disallows the user namespace Chromium uses for its sandbox.
export AGENT_BROWSER_ARGS=--no-sandbox
agent-browser open 'data:text/html,<title>office-bridge</title>' | grep office-bridge
agent-browser close
unset AGENT_BROWSER_ARGS
pass "Linux headless Chromium loaded a local page"
sed -i '/agent-desktop.enable/d; $i\  office.hex.enable = true;\n  office.hex.model = "speech";\n  office.browser.deadbolt = true;' office.nix
commit missing
activate
if hex --version 2>err; then fail "unexpected Hex"; fi
grep 'Windows interop' err
if office-deadbolt check 2>err; then fail "unexpected Deadbolt"; fi
grep 'WSL interop' err
bridge=$(readlink -f "$(command -v office-deadbolt)")
registration=$(nix-store -q --references "${bridge%/bin/*}" | grep -- '-office-deadbolt-registration$')
test -s "$registration/deadbolt.py"
test -s "$registration/DeadboltWsl.cs"
! command -v agent-desktop || fail "Agent Desktop still on PATH"
pass "absent Hex and Deadbolt reported; Agent Desktop withdrawn"
cat >"$HOME/hex-fixture" <<'SCRIPT'
set -eu
echo "$*" >>"$HOME/hex-invocations"
case "$*" in
  "labs list") if [[ -f $HOME/labs ]]; then cat "$HOME/labs"; fi ;;
  "labs on opencode-in-wsl") echo "opencode-in-wsl on" >"$HOME/labs" ;;
  "model list --json") cat "$HOME/models" ;;
  "model install speech") touch "$HOME/requested" ;;
  mcp) exec bash /src/nix/tests/fixtures/third-party/mcp.sh ;;
  *) exit 64 ;;
esac
SCRIPT
sed -i "1i#!$(command -v bash)\\nexport PATH=$PATH" "$HOME/hex-fixture"
chmod +x "$HOME/hex-fixture"
sed -i '$d' office.nix
cat >>office.nix <<'NIX'
  office.hex.executable = "/home/dev/hex-fixture";
  office.browser.deadbolt = false;
  office.opencode.server = {
    enable = true;
    passwordSecret = "test";
    environment.OPENCODE_DISABLE_MODELS_FETCH = "1";
  };
  office.secrets.test.path = "/home/dev/password";
}
NIX
sed -i '/deadbolt = true/d' office.nix
rm err
commit fixture
umask 077
cat /proc/sys/kernel/random/uuid >"$HOME/password"
activate
if office-hex check 2>err; then fail "missing Labs accepted"; fi
grep 'missing opencode-in-wsl' err
echo 'opencode-in-wsl off' >"$HOME/labs"
if office-hex check 2>err; then fail "off accepted"; fi
grep 'is off' err
echo '{"status":"models","models":[]}' >"$HOME/models"
if office-hex apply 2>err; then fail "unknown model accepted"; fi
grep 'no model speech' err
echo '{"status":"models","models":[{"id":"speech","selected":false}]}' >"$HOME/models"
if office-hex apply 2>err; then fail "managed download"; fi
grep 'blocked: Hex model installation' err
test ! -e "$HOME/requested"
if grep 'model install' "$HOME/hex-invocations"; then fail "model installer reached child"; fi
if office-hex check 2>err; then fail "pending install accepted"; fi
grep 'install outside Office first' err
sed -i s/false/true/ "$HOME/models"
office-hex apply
office-hex check
test ! -e "$HOME/requested"
pass "Labs and model selection reconcile against a Windows contract fixture"
unit=$(jq -r .services.opencode.unit "$MANIFEST")
start=$(sed -n 's/^ExecStart=//p' "$unit")
setsid "$start" >"$HOME/server.log" 2>&1 </dev/null &
pid=$!
trap 'kill -- -"$pid" 2>/dev/null || :' EXIT
office check --wait --timeout 45 >ready
jq -e '.loaded | (.skills | contains(["browser-automation","hex"])) and (.mcp | contains(["agent-browser","browse","hex"]))' ready
pass "OpenCode loaded both skills and connected to two real browser MCPs and Hex fixture"
