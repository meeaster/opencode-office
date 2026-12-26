fixture_admit AWS
owner
with_opencode
sed -i '$d' office.nix
cat >>office.nix <<'EOF'
  office.opencode.enable = true;
  office.github = { enable = true; readonly = true; };
  office.atlassian.enable = true;
  office.datadog = { enable = true; toolsets = [ "core" "apm" ]; };
  office.aws = { enable = true; emulator = true; storage = "persistent"; sam = true; cdk = true; };
  office.executor = { enable = true; catalogApps = [ "whoop" ]; };
  office.design = { enable = true; };
  office.chatgpt-apps = { enable = true; opencodeMcp = true; };
}
EOF
commit providers
activate
for tool in aws sam cdk twg actionlint zizmor act shellcheck pup; do "$tool" --version; done
pass "real provider tool versions"
cfg=$(jq -r .opencodeConfig "$MANIFEST")
jq -e '.mcp.servers.atlassian.type=="remote" and .mcp.servers.datadog.url=="https://mcp.datadoghq.com/v1/mcp?toolsets=core,apm" and (.plugins|length)==4' "$cfg/opencode.json"
for s in floci twg twg-jira twg-confluence; do test -s "$cfg/skills/$s/SKILL.md"; done
jq -e '.executor.catalogApps == ["whoop"] and (.executor|has("apps")|not) and (.executor|has("tsc")|not)' "$MANIFEST"
floci=$(jq -r .compose.services.floci.source "$MANIFEST")
grep -F '127.0.0.1:' "$floci"
if grep -F 'docker.sock' "$floci"; then fail socket; fi
pass "OAuth settings, four plugin bundles, TWG and Floci skills, catalog apps, socket-free emulator"
jq -e --slurpfile lock /src/nix/modules/desktop/runtime/package-lock.json '
  .acquisitions as $pins | $lock[0].packages | del(.[""]) |
  all(.[]; . as $p | any($pins[]; .url == $p.resolved and .hash == $p.integrity))
' "$MANIFEST"
pass "bridge declares its locked build dependencies with Desktop disabled"
unit=$(jq -r '.services."chatgpt-apps".unit' "$MANIFEST")
start=$(sed -n 's/^ExecStart=//p' "$unit")
probe=$(jq -r '.checks."chatgpt-apps"' "$MANIFEST")
"$start" >"$HOME/bridge.log" 2>&1 &
pid=$!
trap 'kill "$pid" 2>/dev/null || true' EXIT
for _ in {1..60}; do
  if curl -s -o /dev/null http://127.0.0.1:41442/ready; then break; fi
  sleep .2
done
kill -0 "$pid" || { cat "$HOME/bridge.log"; fail bridge; }
test "$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:41442/ready)" = 401
"$probe"
pass "real bridge ExecStart: authenticated MCP initialize for each route; unauthenticated rejected"
sed -i 's/office.chatgpt-apps = {/office.chatgpt-apps = { bridgePort = 41443;/' office.nix
commit port
activate
next=$(jq -r '.services."chatgpt-apps".unit' "$MANIFEST")
test "$unit" != "$next"
"$probe"
kill "$pid"
wait "$pid" || test "$?" = 143
"$start" >"$HOME/restart.log" 2>&1 &
pid=$!
for _ in {1..60}; do
  if curl -s -o /dev/null http://127.0.0.1:41442/ready; then break; fi
  sleep .2
done
"$probe"
pass "changed bridge port produces a new unit; held launch still serves the approved port"
