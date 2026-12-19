owner
with_opencode
third_party
cat >local.nix <<'NIX'
{ inputs, ... }: {
  imports = [ inputs.office.homeModules.ai-dev ];
  office = {
    ticker.enable = true;
    agent.mcp.ticker.secretEnv.EXAMPLE_TOKEN = "test";
    secrets.test.path = "/home/dev/password";
    opencode.server = {
      enable = true;
      passwordSecret = "test";
      environment.OPENCODE_DISABLE_MODELS_FETCH = "1";
    };
  };
}
NIX
commit server
umask 077
cat /proc/sys/kernel/random/uuid >"$HOME/password"
generation=$(build)
activate
unit=$(jq -r .services.opencode.unit "$MANIFEST")
test ! -e "$HOME/.config/systemd/user/office-personal-opencode.service"
test ! -e "$HOME/.config/opencode/opencode.json"
office status | jq -e '.running.unavailable and .approved == null'
if office check --wait --timeout 0; then fail "stopped server ready"; fi
pass "held definition is data and stopped server is not ready"

sed -i '/ticker.enable/a\    tools.jq = { bins = [ "jq" ]; floors.test = "1.7"; };' local.nix
commit unrelated-tool
activate
jq -e --arg unit "$unit" '.tools.jq.bins.jq and .services.opencode.unit == $unit' "$MANIFEST"
pass "unrelated tool change leaves the held server unit identical"
git revert --no-edit HEAD
activate
wrapper=$(jq -r .mcpServers.ticker.command "$(jq -r .claude.mcp "$MANIFEST")")
chmod 644 "$HOME/password"
if "$wrapper" true 2>"$HOME/mcp-error.log"; then fail "accepted readable secret"; fi
grep -F "$HOME/password" "$HOME/mcp-error.log" | grep -F 'mode 400 or 600'
chmod 600 "$HOME/password"
pass "MCP wrapper diagnoses insecure secret permissions"

mkdir "$HOME/bin"
cat >"$HOME/bin/claude" <<'SCRIPT'
#!/usr/bin/env bash
set -eu
test "$CLAUDE_CONFIG_DIR" = "$HOME/.local/state/office/personal/claude"
test "$DISABLE_AUTOUPDATER" = 1
test "$1" = --plugin-dir
jq -e '.name == "office-personal"' "$2/.claude-plugin/plugin.json"
test -s "$2/skills/ticker/SKILL.md"
test "$3" = --mcp-config
jq -e '.mcpServers.ticker.command' "$4"
test "$5" = --append-system-prompt-file
grep 'Use ticker' "$6"
SCRIPT
chmod +x "$HOME/bin/claude"
PATH=$HOME/bin:$PATH office-claude
pass "Claude launcher supplies scoped skills, instructions and MCP to a contract fixture"

start=$(sed -n 's/^ExecStart=//p' "$unit")
grep -Fq 'serve --service --hostname 127.0.0.1 --port 4096' "$start"
config="$HOME/.local/state/office/personal/opencode-config/service.json"
mkdir -p "$(dirname "$config")"
echo '{"password":"stale","cors":["https://example.invalid"]}' >"$config"
setsid "$start" >"$HOME/server.log" 2>&1 </dev/null &
pid=$!
trap 'kill -- -"$pid" 2>/dev/null || :' EXIT
office check --wait >"$HOME/ready.log" || { grep -vFf "$HOME/password" "$HOME/server.log" | tail -20; fail startup; }
cat "$HOME/ready.log"
registration="$HOME/.local/state/opencode/service.json"
for file in "$config" "$registration"; do
  test "$(stat -c %a "$file")" = 600
  jq -e --rawfile key "$HOME/password" '.password == ($key | rtrimstr("\n"))' "$file" >/dev/null
done
jq -e '.cors == ["https://example.invalid"]' "$config"
jq -e --argjson pid "$pid" '.pid == $pid' "$registration"
pass "foreground service registers the runtime credential and preserves local settings"
jq -e --argjson pid "$pid" '.pid == $pid and .version == "2.5.1" and
  (.loaded.skills | index("ticker")) != null and (.loaded.mcp | index("ticker")) != null and
  (.loaded.plugins | index("example.ticker")) != null' "$HOME/ready.log"
jq -e --argjson pid "$pid" '.version == "1.0" and .pid == $pid' "$HOME/ticker-loaded.json"
test ! -e ticker-loaded.json
test "$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:4096/api/info)" = 401
pass "authenticated real server reports active plugin, connected MCP and loaded skill"
echo 'throw "untrusted project evaluated"' >flake.nix
printf 'preload = ["./bad.ts"]\n' >bunfig.toml
echo 'throw Error("project preload executed")' >bad.ts
office status >"$HOME/status.log"
jq -e '.desired.version == .running.version and .running.problems == [] and .approved == null' "$HOME/status.log"
office check >"$HOME/check.log" 2>&1
pass "status and checks use recorded generation despite untrusted checkout"

bun --no-env-file --config=/dev/null -e '
const password = (await Bun.file(process.env.HOME + "/password").text()).trim()
for (const route of ["config","info","mcp","plugin"]) {
  const res = await fetch(`http://127.0.0.1:4096/api/${route}`, {
    headers: { authorization: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}` }
  })
  if (!res.ok || (await res.text()).includes(password)) process.exit(1)
}'
ps axww -o args >"$HOME/args"
nix-store -qR "$generation" >"$HOME/closure"
nix-store -qR "$(nix-store -qd "$generation")" >>"$HOME/closure"
mapfile -t paths < <(sort -u "$HOME/closure")
test "${#paths[@]}" -gt 1
if LC_ALL=C grep -raFl -f "$HOME/password" -- "${paths[@]}" "$HOME"/*.log "$HOME/args" "$HOME/.local/share"; then
  fail "canary leaked"
else
  test "$?" = 1
fi
pass "no canary in closure, derivation inputs, runtime logs, API or process arguments"
