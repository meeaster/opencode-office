# Use a self-hosted Office flake so every input has genuine independent age.
mkdir config
cd config
cp -R /src/{flake.nix,flake.lock,nix,packages} .
cp nix/template/office.nix .
sed -i '/^  office.name/a\  office.opencode.enable = true;\n  office.update.directory = "/home/dev/config";' office.nix
sed -i '/^      overlays.default/i\      homeConfigurations.personal = self.lib.mkOffice { inputs = { inherit self; }; modules = [ ./office.nix ]; };' flake.nix
cp "$TESTS/fixtures/update-previous.json" pins.json
# This disposable helper alone models the seven missing checksum authorities.
sed -i 's|--config=/dev/null|--config=/dev/null --preload /src/nix/tests/fixtures/admission/observer.mjs|' nix/pkgs/office.nix
git init -q
commit old
activate
# The self-hosting source includes the entire catalog. Fixture age applies only
# to the catalog's independently unprovable archives, not either OpenCode pin.
bun --no-install "$TESTS/fixtures/admission/state.mjs" "$MANIFEST" releases
jq -e '.tools.opencode.version=="2.5.0" and .update.admitCommand==["office","policy","admit"]' "$MANIFEST"
# Discovery is a fixture. The applied CLI authenticates the exact release
# against the trusted collection and runs the normal frozen build transaction.
cat >"$HOME/discover.ts" <<'TS'
import update from "/src/nix/helper/commands/update.ts"
const m = await Bun.file(process.env.MANIFEST).json()
const {opencode:pin} = await Bun.file("/src/nix/modules/update/pins.json").json()
m.update.inputs.unapproved = "fixture/unknown"
const hash = process.argv[2] === "corrupt" ? "0".repeat(64) : pin.hash
await update(m, [], async () => [{
  tag_name:"v"+pin.version, draft:false, prerelease:false, published_at:pin.releaseDate,
  assets:[{name:pin.url.split("/").pop(), created_at:pin.releaseDate, digest:"sha256:"+hash, browser_download_url:pin.url}]
}])
TS
if bun --no-install "$HOME/discover.ts" corrupt >"$HOME/refused" 2>&1; then fail "admitted altered pin"; fi
grep 'policy admission refused' "$HOME/refused"
jq -e '.status=="blocked" and .phase=="admission"' "$(jq -r .stateDir "$MANIFEST")/updates/last.json"
git diff --exit-code HEAD -- pins.json
test "$(opencode --version)" = 'opencode v2.5.0'
pass "fixture observations: policy admit refused altered release before build"
bun --no-install "$HOME/discover.ts"
test "$(opencode --version)" = 'opencode v2.5.1'
jq -e '.outcomes["input unapproved"]=="blocked: unexpected flake source" and .outcomes["pin opencode"]=="updated"' "$(jq -r .stateDir "$MANIFEST")/updates/last.json"
cmp pins.json /src/nix/modules/update/pins.json
test "$(git diff-tree --no-commit-id --name-only -r HEAD)" = pins.json
office policy check --json | jq -e '.ok'
pass "fixture observations: default admission, frozen build, activation and commit of the reviewed next version"

# Force retention to reject a malformed history entry only after persistence.
cp "$TESTS/fixtures/update-previous.json" pins.json
commit previous
activate
state=$(jq -r .stateDir "$MANIFEST")/updates
echo '["outside-the-generation-directory"]' >"$state/history.json"
if bun --no-install "$HOME/discover.ts" >"$HOME/retention" 2>&1; then fail "retention error hidden"; fi
grep -F 'invalid update history' "$HOME/retention"
jq -e '.status=="updated, retention failed" and .phase=="retention"' "$state/last.json"
test -f "$state/transaction.json"
test "$(opencode --version)" = 'opencode v2.5.1'
git diff --exit-code HEAD -- pins.json
cmp pins.json /src/nix/modules/update/pins.json
pass "fixture observations: post-commit retention failure preserves the verified switch and names the recovery phase"
