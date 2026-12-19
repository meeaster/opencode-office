owner
with_opencode
sed -i '$d' office.nix
cat >>office.nix <<'NIX'
  office.secrets.server.path = "/home/dev/password";
  office.opencode = {
    enable = true;
    projectConfig = true;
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
  ln -s "$config/opencode.json" "$HOME/next"
  mv -Tf "$HOME/next" "$HOME/office/.opencode/opencode.json"
}
generation A
unit=$(jq -er .services.opencode.unit "$MANIFEST")
command=$(sed -n 's/^ExecStart=//p' "$unit")
setsid "$command" >"$HOME/server.log" 2>&1 </dev/null &
pid=$!
trap 'kill -- -"$pid" 2>/dev/null || :' EXIT
office ready --timeout 15 | jq "{version,pid,problems}"
exe=$(realpath "$(jq -er .opencode.executable "$MANIFEST")")
test "$(readlink "/proc/$pid/exe")" = "$exe"
echo "OpenCode $pid: $exe"
log="$HOME/.local/share/opencode/log/opencode.log"
grep -Fx "A $pid" "$HOME/activations"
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
kill -- -"$pid"
wait "$pid" || :
trap - EXIT
grep -E 'path=/home/dev/office/\.opencode .*backend=inotify' "$log" || { tail -20 "$log"; fail "no project inotify watcher"; }
if grep -F 'watcher backend not supported' "$log"; then fail "native watcher unavailable"; fi
pass "atomic project config replacement activates the new plugin in the running server"
