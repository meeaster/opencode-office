# Evaluation only: neither Blender nor ROCm is built or downloaded.
nix eval --impure --json --expr '
  let office = builtins.getFlake "git+file:///src";
      profile = wslHip: (office.lib.mkOffice { modules = [{
        home = { username = "dev"; homeDirectory = "/home/dev"; stateVersion = "26.11"; };
        office.name = "amd";
        office.baku = { enable = true; inherit wslHip; };
      }]; }).config.office.tools.baku.provenance;
  in { cpu = profile false; hip = profile true; }
' >profiles
jq -e --slurpfile pins /src/nix/policy/releases.json '
  .cpu.dependencies as $cpu | .hip.dependencies as $hip |
  (.cpu | del(.dependencies)) == (.hip | del(.dependencies)) and
  ($cpu | length == 1 and (.[0].url | contains("anomalyco/baku"))) and
  ($hip[0:1] == $cpu) and ($hip | length == 8) and
  ($hip[1:7] | map(.url) | sort) == ($pins[0] | keys | map(select(startswith("https://repo.radeon.com/")))) and
  ($hip[7].url | startswith("https://github.com/ROCm/librocdxg/")) and
  all($hip[1:][]; . as $p | $pins[0][$p.url] | .hash == $p.sha256 and .version == $p.version)
' profiles
pass "wslHip adds precisely six ROCm pins and the bridge to CPU Baku"

gpg=$(nix build --no-link --print-out-paths --impure --expr '(builtins.getFlake "git+file:///src").inputs.nixpkgs.legacyPackages.x86_64-linux.gnupg.out')
ln -s "$gpg" gnupg
cp -R /src/nix/helper .
mkdir policy candidate
cp /src/nix/policy/releases.json policy/
cp /src/flake.lock candidate/
mkdir -m700 signing
export GNUPGHOME=$HOME/signing
for id in signer wrong; do
  "$gpg/bin/gpg" --batch --pinentry-mode loopback --passphrase '' --quick-generate-key "$id <${id}@example.invalid>" ed25519 sign 0
done
"$gpg/bin/gpg" --export --armor signer >keys.asc
"$gpg/bin/gpg" --export --armor wrong >wrong.asc
"$gpg/bin/gpg" --export --armor >bundle.asc
"$gpg/bin/gpg" --with-colons --list-keys signer | awk -F: '$1 == "fpr" {print $10}' >fingerprint
bun --no-install "$TESTS/fixtures/admission/amd.mjs"
