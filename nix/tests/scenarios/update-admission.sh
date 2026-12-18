# Use a self-hosted Office flake so every input has genuine independent age.
mkdir config
cd config
cp -R /src/{flake.nix,flake.lock,nix,packages} .
cp nix/template/office.nix .
sed -i '/^  office.name/a\  office.opencode.enable = true;\n  office.toolsLock = ./tools.lock.json;\n  office.tools.opencode.source = "upstream";\n  office.update.directory = "/home/dev/config";' office.nix
sed -i '/^      overlays.default/i\      homeConfigurations.personal = self.lib.mkOffice { inputs = { inherit self; }; modules = [ ./office.nix ]; };' flake.nix
cp "$TESTS/fixtures/n3/old.json" tools.lock.json
git init -q
commit old
nix eval --no-update-lock-file --json .#homeConfigurations.personal.config.office.manifest >"$HOME/trusted.json"
OFFICE_MANIFEST="$HOME/trusted.json" bun --no-install /src/nix/helper/main.ts policy admit ".#personal" --json
activate
jq -e '.tools.opencode.version=="2.5.0" and .update.admitCommand==["office","policy","admit"]' "$MANIFEST"
# Discovery is a fixture. The applied CLI authenticates the exact release
# against the trusted collection and runs the normal frozen build transaction.
cat >"$HOME/discover.ts" <<'TS'
import update from "/src/nix/helper/commands/update.ts"
const m = await Bun.file(process.env.MANIFEST).json()
const pin = (await Bun.file("/src/nix/tests/fixtures/n3/new.json").json()).tools.opencode
const {url,hash:sri} = pin.systems["x86_64-linux"]
if (process.argv[2] === "unapproved") m.update.inputs.unapproved = "fixture/unknown"
const hash = process.argv[2] === "corrupt" ? "0".repeat(64) : Buffer.from(sri.slice(7),"base64").toString("hex")
await update(m, [], async () => [{
  tag_name:"v"+pin.version, draft:false, prerelease:false, published_at:pin.published,
  assets:[{name:url.split("/").pop(), created_at:pin.published, digest:"sha256:"+hash, browser_download_url:url}]
}])
TS
if bun --no-install "$HOME/discover.ts" corrupt >"$HOME/refused" 2>&1; then fail "admitted altered pin"; fi
grep 'policy admission refused' "$HOME/refused"
jq -e '.status=="blocked" and .phase=="admission"' "$(jq -r .stateDir "$MANIFEST")/updates/last.json"
git diff --exit-code HEAD -- tools.lock.json
test "$(opencode --version)" = 'opencode v2.5.0'
pass "fixture discovery, real admission: policy admit refused altered release before build"
if bun --no-install "$HOME/discover.ts" unapproved; then fail "ignored policy refusal"; fi
git diff --exit-code HEAD -- tools.lock.json
bun --no-install "$HOME/discover.ts"
test "$(opencode --version)" = 'opencode v2.5.1'
jq -e '.outcomes["pin opencode"]=="updated"' "$(jq -r .stateDir "$MANIFEST")/updates/last.json"
cmp tools.lock.json /src/nix/tests/fixtures/n3/new.json
test "$(git diff-tree --no-commit-id --name-only -r HEAD)" = tools.lock.json
office policy check --json | jq -e '.ok'
pass "fixture discovery, real admission: default admission, frozen build, activation and commit of the reviewed next version"

# Force retention to reject a malformed history entry only after persistence.
cp "$TESTS/fixtures/n3/old.json" tools.lock.json
commit previous
activate
state=$(jq -r .stateDir "$MANIFEST")/updates
echo '["outside-the-generation-directory"]' >"$state/history.json"
if bun --no-install "$HOME/discover.ts" >"$HOME/retention" 2>&1; then fail "retention error hidden"; fi
grep -F 'invalid update history' "$HOME/retention"
jq -e '.status=="updated, retention failed" and .phase=="retention"' "$state/last.json"
test -f "$state/transaction.json"
test "$(opencode --version)" = 'opencode v2.5.1'
git diff --exit-code HEAD -- tools.lock.json
cmp tools.lock.json /src/nix/tests/fixtures/n3/new.json
pass "fixture discovery, real admission: post-commit retention failure preserves the verified switch and names the recovery phase"
