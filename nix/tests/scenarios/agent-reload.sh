owner
with_opencode
sed -i '$d' office.nix
cat >>office.nix <<'NIX'
  office.agent.skills.ticker.source = ./skill;
  office.agent.mcp.middle.command = [ "bash" "/home/dev/mcp.sh" ];
  office.secrets.server.path = "/home/dev/password";
  office.opencode = {
    enable = true;
    projectConfig = true;
    settings = {
      model = "fixture/middle";
      providers.fixture = {
        name = "middle";
        package = "@opencode/ai/providers/openai-compatible";
        settings.baseURL = "http://127.0.0.1:1";
        models = { global = {}; middle = {}; project = {}; };
      };
      agents.layer.description = "middle";
    };
    bundles.probe = { origin = "local"; source = ./probe; assets = [ "data" ]; };
    server = {
      enable = true;
      passwordSecret = "server";
      environment.OPENCODE_DISABLE_MODELS_FETCH = "1";
      environment.OPENCODE_LOG_LEVEL = "DEBUG";
    };
  };
}
NIX
umask 077
cat /proc/sys/kernel/random/uuid >"$HOME/password"
mkdir -p probe/{plugin,data} "$HOME/office/.opencode"
cp -r "$TESTS/fixtures/third-party/skill" .
cp "$TESTS/fixtures/third-party/mcp.sh" "$HOME/"
sed -i "s|^  jq |  $(command -v jq) |" "$HOME/mcp.sh"
mkdir -p "$HOME/.config/opencode"
service="$HOME/.config/opencode/service.json"
jq -n --rawfile key "$HOME/password" '{password: ($key | rtrimstr("\n")), port: 4096}' >"$service"
layer() {
  mkdir "$HOME/$1"
  echo "export default { id: '$1', setup() {} }" >"$HOME/$1/index.js"
  cat >"$2" <<JSON
{
  "plugins": [{"package":"$HOME/$1"}],
  "model": "fixture/$1",
  "providers": {"fixture": {"name": "$1"}},
  "agents": {"layer": {"description": "$1"}},
  "mcp": {"servers": {"$1": {"type": "local", "command": ["bash", "$HOME/mcp.sh"]}}}
}
JSON
}
layer global "$HOME/.config/opencode/opencode.json"
layer project "$HOME/office/.opencode/opencode.jsonc"
sha256sum "$service" "$HOME/.config/opencode/opencode.json" "$HOME/office/.opencode/opencode.jsonc" >"$HOME/owner.sha256"
generation() {
  local gen plan asset config
  echo "$1" >probe/data/value
  cat >probe/plugin/index.ts <<TS
import { appendFileSync } from "node:fs"
export default {
  id: "probe",
  setup() { appendFileSync("$HOME/activations", "$1 " + process.pid + "\\n") }
}
TS
  commit "$1"
  gen=$(build)
  "$gen/activate"
  hash -r
  nix-store -qR "$gen" >"$HOME/closure"
  plan=$(grep -- '-office-plugins.json$' "$HOME/closure")
  grep -Fx "$(jq -er .plugins.probe.bundle "$plan")" "$HOME/closure"
  asset=$(jq -er .plugins.probe.assets.data "$plan")
  grep -Fx "$(cut -d/ -f1-4 <<<"$asset")" "$HOME/closure"
  grep -Fx "$1" "$asset/value"
  config=$(jq -er .opencodeConfig "$MANIFEST")
  grep -Fx "$(realpath "$config/opencode.json")" "$HOME/closure"
  jq -e '.mcp.servers.middle.type == "local"' "$config/opencode.json"
  runtime=$(jq -er .stateDir "$MANIFEST")/opencode-config
  test "$(readlink "$runtime/opencode.json")" = "$config/opencode.json"
  test ! -e "$HOME/office/.opencode/opencode.json"
  test ! -e "$HOME/office/.opencode/skills"
}
generation A
unit=$(jq -er .services.opencode.unit "$MANIFEST")
command=$(sed -n 's/^ExecStart=//p' "$unit")
mv "$service" "$HOME/saved-service"
if timeout 5 "$command" 2>"$HOME/start-error"; then fail "started without global service configuration"; fi
grep -F "owner-only local service.json" "$HOME/start-error"
test ! -e "$service"
mv "$HOME/saved-service" "$service"
setsid "$command" >"$HOME/server.log" 2>&1 </dev/null &
pid=$!
trap 'kill -- -"$pid" 2>/dev/null || :' EXIT
office check --wait --timeout 15 >"$HOME/ready"
jq -e '.loaded | (["global","office.personal.probe","project"] - .plugins == []) and
  (["global","middle","project"] - .mcp == []) and (.skills | index("ticker"))' "$HOME/ready"
jq '{version,pid,problems}' "$HOME/ready"
bun --no-install --no-env-file --config=/dev/null -e '
  const password = (await Bun.file(process.env.HOME + "/password").text()).trim()
  const authorization = "Basic " + Buffer.from("opencode:" + password).toString("base64")
  async function get(route) {
    const response = await fetch("http://127.0.0.1:4096/api/" + route, {
      headers: { authorization, "x-opencode-directory": "/home/dev/office" }
    })
    if (!response.ok) throw Error(route + ": " + response.status)
    return (await response.json()).data
  }
  const model = await get("model/default")
  if (model.providerID !== "fixture" || model.id !== "project") throw Error("model precedence")
  if (!(await get("agent")).some(a => a.id === "layer" && a.description === "project")) throw Error("agent precedence")
  if (!(await get("provider")).some(p => p.id === "fixture" && p.name === "project")) throw Error("provider precedence")
'
pass "all three layers contribute plugins and MCP servers; project model, provider and agent win"
exe=$(realpath "$(jq -er .opencode.executable "$MANIFEST")")
test "$(readlink "/proc/$pid/exe")" = "$exe"
echo "OpenCode $pid: $exe"
log="$HOME/.local/share/opencode/log/opencode.log"
grep -Fx "A $pid" "$HOME/activations"
inode=$(printf %x "$(stat -c %i "$runtime")")
grep -h "inotify .*ino:$inode " /proc/"$pid"/fdinfo/* | cut -c1-75
# No requests from this point: plugin setup records the reload independently.
generation B
next=$(jq -er .services.opencode.unit "$MANIFEST")
cmp "$unit" "$next"
test "$unit" = "$next"
pass "stable project service unit $unit; both generations root their plugin and assets"
for _ in {1..100}; do
  grep -Fqx "B $pid" "$HOME/activations" && break
  sleep .1
done
grep -Fx "B $pid" "$HOME/activations"
test "$(readlink "/proc/$pid/exe")" = "$exe"
sha256sum -c "$HOME/owner.sha256"
kill -- -"$pid"
wait "$pid" || :
trap - EXIT
grep -E 'path=/home/dev/office/\.opencode .*backend=inotify' "$log"
grep -E "path=$runtime .*backend=(node|inotify)" "$log" || { tail -20 "$log"; fail "no explicit inotify watcher"; }
if grep -F 'watcher backend not supported' "$log"; then fail "native watcher unavailable"; fi
pass "atomic explicit config replacement activates the new plugin in the running server"
