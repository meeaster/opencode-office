policy=/src/nix/helper/aws
pin=$policy/binding.json
sig=$policy/aws.sig
key=$policy/aws.asc
fingerprint=$(jq -er .fingerprint "$pin")
sha=$(jq -er .sha256 "$pin")
zip=$(nix-store --print-fixed-path sha256 "$sha" "$(basename "$(jq -er .url "$pin")")")
gpg=$(nix build --no-link --print-out-paths --impure --expr '(builtins.getFlake "git+file:///src").inputs.nixpkgs.legacyPackages.x86_64-linux.gnupg.out')
export PATH="$gpg/bin:$PATH"
verify() { bash "$policy/verify.sh" "$@"; }
reject() { if verify "$@"; then fail "accepted invalid AWS signature or hash"; fi; }
mkdir -m700 signing
export GNUPGHOME=$HOME/signing
gpg --batch --pinentry-mode loopback --passphrase '' --quick-generate-key 'Wrong <wrong@example.invalid>' rsa2048 sign 0
gpg --export --armor >wrong.asc
wrong=$(gpg --with-colons --list-keys | awk -F: '$1 == "fpr" {print $10}')
echo fixture >archive
gpg --batch --digest-algo SHA512 --detach-sign archive
hash=$(sha256sum archive | cut -d' ' -f1)
verify archive archive.sig wrong.asc "$wrong" "$hash"
reject archive archive.sig wrong.asc "$fingerprint" "$hash"
reject archive archive.sig "$key" "$fingerprint" "$hash"
reject archive archive.sig wrong.asc "$wrong" "$sha"
echo tampered >>archive
reject archive archive.sig wrong.asc "$wrong" "$(sha256sum archive | cut -d' ' -f1)"
pass "fixture: wrong signer even when imported, missing signer, changed hash and altered signed bytes refused"
bun --no-install "$TESTS/fixtures/admission/aws.mjs"
# No ZIP download. A cold store still runs all negative and metadata tests.
if test -f "$zip"; then
  verify "$zip" "$sig" "$key" "$fingerprint" "$sha"
  pass "AWS documented signer and SHA256 verified against existing $zip"
  expr='let pkgs = (builtins.getFlake "git+file:///src").inputs.nixpkgs.legacyPackages.x86_64-linux;
    provider = (import /src/nix/modules/aws/tools.nix { inherit pkgs; inherit (pkgs) lib; }).aws;
    catalog = (import /src/nix/modules/tools/releases.nix { inherit pkgs; }).aws-cli;
    in assert catalog.drvPath == provider.drvPath; provider'
  test "$(nix eval --offline --impure --raw --expr "($expr).src.outPath")" = "$zip"
  out=$(nix build --offline --no-link --print-out-paths --impure --expr "$expr")
  "$out/bin/aws" --version | grep -F 'aws-cli/2.40.4 '
  pass "warm only: catalog and provider share verified derivation"
else
  echo "No existing AWS ZIP: real signature and packaging checks unavailable"
fi

# Exercise the packaged helper on a single declared URL. A stale, generic
# URL+hash receipt does not establish observation of the signed binding.
owner
activate
mkdir -p candidate/nix/policy
cp /src/flake.lock candidate/
jq 'with_entries(select(.key | startswith("https://awscli.amazonaws.com/")))' /src/nix/policy/releases.json >candidate/nix/policy/releases.json
url=$(jq -er .url "$pin")
state=$(jq -er .stateDir "$MANIFEST")/admission
mkdir -p "$state"
jq -n --arg url "$url" --arg hash "$sha" '{($url+"#sha256="+$hash): {kind:"first-seen",time:"2001-01-01T00:00:00Z",metadata:$url}}' >"$state/first-seen.json"
if office policy admit candidate --json >/out/aws-admit.json; then fail "accepted legacy observation"; fi
jq -e --arg url "$url" '.reasons==[$url+": younger than 72 hours"] and any(.paths[]; .path==$url and .evidence.kind=="first-seen-pending" and .evidence.eligibleFrom)' /out/aws-admit.json
jq -e --arg url "$url" --arg hash "$sha" 'length==2 and any(keys[]; startswith($url+"#sha256="+$hash+"&binding="))' "$state/first-seen.json"
pass "packaged helper starts a new signed-object observation despite old generic record"
