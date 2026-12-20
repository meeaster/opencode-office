owner
cat >>office.nix.tmp <<'EOF'
  office.secretStore = {
    enable = true;
    entries = {
      "test.KEY".file = true;
      "test.OTHER" = {};
      "test.RANDOM".generate = "hex";
    };
  };
EOF
sed -i '$d' office.nix
cat office.nix.tmp >> office.nix
echo '}' >>office.nix
rm office.nix.tmp
commit secrets
activate
office secrets init >/dev/null
state=$(jq -r .stateDir "$MANIFEST")
key=$HOME/.config/sops/age/keys.txt
file=$state/secrets/files/test.KEY
test "$(stat -c %a "$key")" = 600
canary=canary-$(cat /proc/sys/kernel/random/uuid)
printf %s "$canary" >"$HOME/needle"
printf %s "$canary" | office secrets set test KEY
office secrets get test.KEY | cmp - "$HOME/needle"
office secrets decrypt secrets/provided/test.enc.json | jq -jr '.KEY' | cmp - "$HOME/needle"
office secrets clear
test ! -e "$file"
office secrets apply
test "$(stat -c %a "$file")" = 600
cmp "$file" "$HOME/needle"
jq '.secretStore.directory = "secrets"' "$MANIFEST" >"$HOME/flat"
printf %s "$canary" | OFFICE_MANIFEST="$HOME/flat" office secrets set test KEY
office secrets decrypt secrets/test.enc.json | jq -jr '.KEY' | cmp - "$HOME/needle"
pass "private identity and verified SOPS round trip"
office secrets get test.RANDOM >"$HOME/generated"
test "$(wc -c <"$HOME/generated")" = 64
office secrets get test.RANDOM | cmp - "$HOME/generated"
if office secrets set test.RANDOM </dev/null; then fail generated; fi
if office secrets get test.UNKNOWN; then fail undeclared; fi
pass "generated persists and refuses set; undeclared refused"
mv "$key" "$key.saved"
second=$(office secrets init)
if office secrets get test.KEY >/dev/null; then fail wrong-key; fi
mv "$key" "$key.second"
mv "$key.saved" "$key"
first=$(office secrets init)
sed -i "/enable = true;/a\\    recipients = [ \"$first\" \"$second\" ];" office.nix
commit clone
activate
office secrets rekey test.KEY
mv "$key" "$key.saved"
mv "$key.second" "$key"
office secrets get test.KEY | cmp - "$HOME/needle"
pass "clone recipient rekey; wrong key refused"
printf 'rotated' | office secrets set test.KEY
test "$(<"$file")" = rotated
office secrets remove test.KEY
test ! -e "$file"
if office secrets get test.KEY >/dev/null; then fail removed; fi
pass "rotate and remove"
printf 'other' | office secrets set test.OTHER
jq 'del(.secretStore.entries."test.OTHER")' "$MANIFEST" >"$HOME/withdrawn"
if OFFICE_MANIFEST=$HOME/withdrawn office secrets get test.OTHER >/dev/null; then fail undeclared; fi
OFFICE_MANIFEST=$HOME/withdrawn office secrets remove test.OTHER
jq '.secretStore.identity = (.dir + "/wrong")' "$MANIFEST" >"$HOME/bad"
if OFFICE_MANIFEST=$HOME/bad office secrets init; then fail identity; fi
pass "withdrawn secret remains removable and workspace identity refused"

printf 'retained' | office secrets set test.KEY
test -s "$file"
office release
test ! -e "$file"
test -s "$key"
test "$(office secrets get test.KEY)" = retained
pass "release clears derived plaintext but preserves the encrypted store and identity"
