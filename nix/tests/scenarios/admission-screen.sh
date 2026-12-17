bin=$(nix build --no-link --print-out-paths --impure --expr 'import /src/nix/policy/firewall.nix {pkgs=import (builtins.getFlake "/src").inputs.nixpkgs {system="x86_64-linux";};}')
export BIN="$bin/bin"
for url in https://registry.npmjs.org/tsrs/-/tsrs-7.1.0-rc.2.tgz https://static.crates.io/crates/terminal-control/terminal-control-1.2.1.crate; do
  "$BIN/sfw" --verbose curl -fsSIv "$url" 2>tls >/dev/null
  grep "issuer: CN=Socket Security CA" tls
done
if "$BIN/sfw" bash -c "exit 42"; then fail "lost child failure"; else test "$?" = 42; fi
pass "real Socket proxy TLS interception on registry HEAD requests and child failure propagation"
bun --no-install -e '
  import { inventory, screen } from "/src/nix/helper/admission-packages.ts"
  const pins = inventory("/src")
  console.log("Querying publish metadata for", pins.length, "locked artifacts")
  const ledger = await screen(pins, process.env.BIN, 72, undefined, "/src/nix/policy")
  if (Object.keys(ledger).length !== pins.length) throw Error("incomplete screening")
  await Bun.write("/out/ledger.json", JSON.stringify(ledger, null, 2) + "\n")
'
pass "cold real sfw npm and Cargo admission"
