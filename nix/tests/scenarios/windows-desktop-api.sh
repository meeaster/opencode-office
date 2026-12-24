owner
cp "$TESTS/fixtures/desktop-office.nix" office.nix
cp "$TESTS/fixtures/desktop-provider.mjs" provider.mjs
commit adapters
umask 077
tr -d '\n' </proc/sys/kernel/random/uuid >"$HOME/password"
printf ok >"$HOME/mode"
activate
jq -e '.desktop.pages == .desktop.apis and .desktop.apis == ["atlassian","cron","github","knowledge","office","opencode","workflows"]' "$MANIFEST"
setsid office-desktop serve >"$HOME/server.log" 2>&1 </dev/null &
pid=$!
trap 'kill -- -"$pid" 2>/dev/null || :' EXIT
curl -fsS --retry 6 --retry-connrefused http://127.0.0.1:47831/health >/dev/null
office-desktop check
settings=$(curl -fsS http://127.0.0.1:47831/health | jq -er .generation)
jq -e --slurpfile m "$MANIFEST" '.tools.gh.bins == $m[0].tools.gh.bins' "$settings"
pass "Desktop exposes the manifest launcher even when the underlying executable cannot run directly"
jq -e --slurpfile m "$MANIFEST" '
  .tools["cargo-xwin"].provenance == $m[0].tools["cargo-xwin"].provenance and
  (.tools["cargo-xwin"].provenance.dependencies | length == 1 and (.[0].url | contains("anomalyco/rune/")))' "$settings"
pass "Desktop receives the same Rune dependency as the manifest"
bun --no-install --no-env-file --config=/dev/null "$TESTS/fixtures/desktop-test.mjs"
connection=$(jq -r .desktop.connection "$MANIFEST")
jq -er .token "$connection" >"$HOME/token"
if grep -qF -f "$HOME/password" -f "$HOME/token" "$HOME/server.log"; then fail "credential in log"; else test "$?" = 1; fi
pass "server logs exclude credential canaries"
