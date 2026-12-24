fixture_admit AWS
owner
sed -i '$d' office.nix
cat >>office.nix <<'NIX'
  office.design = { enable = true; executorApp = true; };
}
NIX
commit missing-provider
if build >"$HOME/eval.log" 2>&1; then fail "missing executor"; fi
grep -F 'Executor apps require office.executor.enable' "$HOME/eval.log"
pass "Doop Executor route requires provider"
sed -i '/office.design/c\  office.atlassian = { enable = true; jira = { site = "https://example.atlassian.net"; boards = [ 2 2 ]; }; };\n  office.datadog = { enable = true; toolsets = [ "core" "core" ]; };' office.nix
commit invalid
if build >"$HOME/invalid.log" 2>&1; then fail "duplicate boards and toolsets"; fi
grep -F 'jira.boards must be unique' "$HOME/invalid.log"
grep -F 'datadog.toolsets must be unique' "$HOME/invalid.log"
pass "invalid Jira and Datadog selections diagnosed"
sed -i '/office.atlassian/d;/office.datadog/d' office.nix
sed -i '/office.design/d;$d' office.nix
cat >>office.nix <<'NIX'
  office.policy.sources.registries = [ "example.invalid" ];
  office.name = "fixture-services";
  office.compose.dockerDirectory = "/home/dev/fake";
  office.design = { enable = true; port = 48100; };
  office.aws = { enable = true; emulator = true; storage = "persistent"; };
  office.atlassian = { enable = true; twg = false; opencodeMcp = false; };
  office.datadog = { enable = true; pup = false; opencodeMcp = false; };
}
NIX
sed -i '/lib.mkDefault "personal"/d' office.nix
commit services
activate
jq -e '.tools | keys == ["age","aws-cli","sops"]' "$MANIFEST"
mkdir "$HOME/fake"
export PATH="$HOME/fake:$PATH"
cat >"$HOME/fake/docker" <<'SCRIPT'
#!/usr/bin/env bash
set -euo pipefail
test "$1" = compose
test "$5" = office-fixture-services
if [[ "$*" == *" up -d "* ]]; then
  [[ $DOOP_PORT == 48100 && $DOOP_OAUTH == true && $DOOP_EXECUTOR_APP == false ]]
  [[ $DOOP_DB_PASSWORD =~ ^[0-9a-f]{64}$ && $DOOP_BETTER_AUTH_SECRET =~ ^[0-9a-f]{64}$ ]]
  [[ $DOOP_SECRETS_ENCRYPTION_KEYS =~ ^k1:.{44}$ ]]
  [[ $FLOCI_PORT == 4566 && $FLOCI_STORAGE == persistent ]]
  [[ ! -v DOOP_AGENT_KEY && ! -v AWS_SECRET_ACCESS_KEY && ! -v AWS_ENDPOINT_URL ]]
  printf "%s\n" "$DOOP_DB_PASSWORD" "$DOOP_BETTER_AUTH_SECRET" "$DOOP_SECRETS_ENCRYPTION_KEYS" >"$HOME/seen"
elif [[ "$*" == *" ps "* ]]; then
  printf 'doop\ndoop-db\nfloci\nfloci-ui\n'
elif [[ "$*" != *" down "* ]]; then
  exit 1
fi
printf "%s\n" "$*" >>"$HOME/args"
SCRIPT
chmod +x "$HOME/fake/docker"
umask 077
office secrets init >/dev/null
printf 'dpk_%s' "$(< /proc/sys/kernel/random/uuid)" | office secrets set design DOOP_AGENT_KEY
if office compose up 2>err; then fail "unchecked remote build"; fi
grep 'blocked: Compose build doop' err
test ! -e "$HOME/args"
# Keep the actual service definitions and secret scopes. Replace only the
# acquisition inputs with fixture digests and a closed inline Dockerfile.
base="example.invalid/doop@sha256:$(printf '%064d' 1)"
sed -e '/image: office-doop/d' -e "s|^    build: .*|    pull_policy: build\\n    build:\\n      dockerfile_inline: FROM $base|" \
  -e 's|image: postgres:|image: example.invalid/postgres:|' "$(jq -r .compose.services.design.source "$MANIFEST")" >design.yaml
sed 's|image: floci/|image: example.invalid/floci/|' "$(jq -r .compose.services.floci.source "$MANIFEST")" >floci.yaml
sed -i '/office.name =/a\  office.compose.services.design.source = lib.mkForce ./design.yaml;\n  office.compose.services.floci.source = lib.mkForce ./floci.yaml;' office.nix
mkdir -p nix/policy
awk '/image: / {print $2}' design.yaml floci.yaml | jq -Rn '{images:[inputs|{key:.,value:{metadata:"https://example.invalid/release",releaseDate:"2020-01-01T00:00:00Z"}}]|from_entries}' >nix/policy/ledger.json
commit inline
activate
fixture_images "$MANIFEST"
if office compose up 2>err; then fail "unadmitted base"; fi
grep 'unadmitted Compose registry or image digest' err
test ! -e "$HOME/args"
jq --arg base "$base" '.images[$base]={metadata:"https://example.invalid/base",releaseDate:"2020-01-01T00:00:00Z"}' nix/policy/ledger.json >updated
mv updated nix/policy/ledger.json
commit admit
activate
fixture_images "$MANIFEST"
AWS_SECRET_ACCESS_KEY=not-a-key office compose up
grep -F ' up -d --build ' "$HOME/args"
pass "fixture observations: remote and unadmitted builds refused; admitted inline FROM reaches engine"
office compose check
test -s "$HOME/seen"
cp "$HOME/seen" "$HOME/expected"
office compose down
office compose up
cmp "$HOME/seen" "$HOME/expected"
state=$(jq -r .stateDir "$MANIFEST")
if grep -raFl -f "$HOME/expected" -- "$HOME/args" "$state/compose" "$MANIFEST"; then
  fail "generated credential leaked"
else
  test "$?" = 1
fi
pass "fixture observations: Doop and Floci Compose delivery, persistent generated values, no ambient provider keys or values in argv/receipts"
sed -i '/office.design/d;/office.aws/d;/office.compose.services/d' office.nix
commit withdraw
jq -e '.services | keys == ["design","floci"]' "$state/compose/applied.json"
test -f "$state/compose/enabled"
test "$(grep -c ' down --remove-orphans$' "$HOME/args")" = 1
activate
test "$(grep -c ' down --remove-orphans$' "$HOME/args")" = 2
jq -e '.tools == {} and .compose == null and .secretStore == null and .cli.commands.compose == null' "$MANIFEST"
cp "$HOME/args" "$HOME/withdrawn-args"
if office compose up 2>err; then fail "withdrawn Compose command accepted"; fi
grep -F 'Usage: office' err
cmp "$HOME/args" "$HOME/withdrawn-args"
test ! -e "$state/compose/applied.json"
test ! -e "$state/compose/enabled"
pass "last group removal runs recorded down, clears Compose state and withdraws the command and tools"
