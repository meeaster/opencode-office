# Real registry, trusted controller and cold Socket Firewall. Hold only the
# primary; discovery must independently resolve every Linux dependency.
mkdir config
cd config || exit
cp -R /src/{flake.nix,flake.lock,nix,packages} .
sed -i '/^      overlays.default/i\
      officeSelections.personal = self.lib.toolSelection { inputs = { inherit self; }; modules = [ ./nix/template/office.nix ./selection.nix ]; };\
      homeConfigurations.controller = self.lib.mkOffice { inputs = { inherit self; }; modules = [ ./nix/template/office.nix { office.policy.screening = true; } ]; };\
      homeConfigurations.personal = self.lib.mkOffice { inputs = { inherit self; }; modules = [ ./nix/template/office.nix ./selection.nix ]; };' flake.nix
cat >selection.nix <<'NIX'
{ ... }: {
  office.catalog = [ "wrangler" ];
  office.toolsLock = ./tools.lock.json;
  office.tools.wrangler = { source = "upstream"; hold = "4.176.0"; };
}
NIX
git init -q; commit selection
office_cli() { bun --no-install --no-env-file /src/nix/helper/main.ts "$@"; }
export OFFICE_MANIFEST="$HOME/controller"
nix eval --offline --no-update-lock-file --json .#homeConfigurations.controller.config.office.manifest >"$OFFICE_MANIFEST"
office_cli policy admit .#controller --json >/out/controller.json || { jq .reasons /out/controller.json; fail controller; }
nix build --no-link --no-update-lock-file .#homeConfigurations.controller.activationPackage
nix eval --offline --no-update-lock-file --json .#officeSelections.personal >"$HOME/selection"
OFFICE_MANIFEST="$HOME/selection" office_cli update --lock >tools.lock.json
commit lock
cp tools.lock.json /out/
count=$(jq -er '.tools.wrangler.systems["x86_64-linux"].packages | length + 1' tools.lock.json)
admit() {
  office_cli policy admit .#personal --json "$@" >"/out/$1.json" || { jq .reasons "/out/$1.json"; fail "Wrangler admission"; }
  jq -e --argjson count "$count" '.ok and .tools.wrangler.status=="held" and
    ([.paths[] | select((.classes|index("staged")) and (.classes|index("screened")) and .evidence.receipt.verdict=="allowed")] | length)==$count' "/out/$1.json"
}
admit --verify-metadata
state=$(jq -er .stateDir "$OFFICE_MANIFEST")
child=$(jq -er '.tools.wrangler.systems["x86_64-linux"].packages[0].url' tools.lock.json)
receipt=$(grep -lF "$child" "$state"/admission/npm/*)
mv "$receipt" "$HOME/saved-receipt"
if office_cli policy admit .#personal --offline --json >/out/missing.json; then fail "missing Wrangler screening receipt accepted"; fi
jq -e '.tools.wrangler.status=="refused" and any(.reasons[]; contains("missing offline tool payload or screening receipt"))' /out/missing.json
mv "$HOME/saved-receipt" "$receipt"
admit --offline
nix build --no-link --impure --expr 'with (builtins.getFlake "git+file:///src").inputs.nixpkgs.legacyPackages.x86_64-linux; [ stdenvNoCC patchelf stdenv.cc.cc.lib makeWrapper python315 nodejs_26 ]'
gen=$(nix build --offline --option substitute false --no-link --print-out-paths .#homeConfigurations.personal.activationPackage)
CI=true NO_COLOR=1 "$gen/home-path/bin/wrangler" --version | grep -Fx 4.176.0
OFFICE_MANIFEST="$HOME/selection" office_cli update --lock | cmp tools.lock.json -
export OFFICE_MANIFEST="$gen/home-files/.local/share/office/current.json"
installed() { "$gen/home-path/bin/office" policy check --json; }
installed >/out/installed.json || { jq .reasons /out/installed.json; fail "installed Wrangler policy"; }
jq -e --argjson count "$count" '.ok and ([.paths[] | select((.path|startswith("wrangler ")) and (.classes|index("screened")))] | length)==$count' /out/installed.json
mv "$receipt" "$HOME/saved-receipt"
if installed >/out/installed-missing.json; then fail "installed Wrangler without receipt"; fi
jq -e 'any(.reasons[]; contains("missing Wrangler screening receipt"))' /out/installed-missing.json
mv "$HOME/saved-receipt" "$receipt"
mv "$state/admission/wrangler" "$HOME/saved-graph"
if installed >/out/installed-graph.json; then fail "installed Wrangler without graph"; fi
jq -e 'any(.reasons[]; contains("missing verified offline Wrangler graph"))' /out/installed-graph.json
mv "$HOME/saved-graph" "$state/admission/wrangler"
trace=$(nix build --no-link --print-out-paths --impure --expr '(builtins.getFlake "git+file:///src").inputs.nixpkgs.legacyPackages.x86_64-linux.strace.out')
mkdir worker
cd worker || exit
echo '{"name":"fixture","main":"index.js","compatibility_date":"2025-01-01"}' >wrangler.json
echo 'export default { fetch() { return new Response("fixture-response") } }' >index.js
CI=true npm_config_offline=true "$trace/bin/strace" -f -e trace=connect,sendto,sendmsg -o /out/network.log \
  "$gen/home-path/bin/wrangler" deploy --dry-run --outdir dist
grep -F fixture-response dist/index.js
if grep -E 'AF_INET6?' /out/network.log; then fail "unexpected network request"; fi
pass "Wrangler: real screened graph, offline admission, native bindings, Worker dry run and repeatable lock"
