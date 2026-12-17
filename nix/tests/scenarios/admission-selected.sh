# Self-hosted public fixture: same real HM and nixpkgs lock, no artificial Git clocks.
mkdir candidate
cp -R /src/{flake.nix,flake.lock,nix,packages} candidate/
cd candidate
sed -i '/^      overlays.default/i\
      homeConfigurations = let mk = mod: self.lib.mkOffice { inputs = { inherit self; }; modules = [ ./nix/template/office.nix mod ]; }; in {\
        notes = mk ./nix/presets/notes.nix;\
        aws = mk { office.aws.enable = true; };\
        cpu = mk ({ config, ... }: { office.baku.enable = true; home.file."style-pack".source = config.office.agent.skills.style-pack.source; });\
        gpu = mk ({ config, ... }: { office.baku = { enable = true; wslHip = true; }; home.file."style-pack".source = config.office.agent.skills.style-pack.source; });\
        hidden = mk ({ pkgs, ... }: { home.packages = [ (pkgs.runCommand "hidden" { src = pkgs.fetchurl { url = "https://example.invalid/hidden"; hash = "sha256-gfVzwqCs5wz7l6pNAUwXy9YFywTLrQmtvHqvnAl5ro4="; }; } "touch $out") ]; });\
      };' flake.nix
git init -q; commit reviewed
export OFFICE_MANIFEST="$HOME/trusted.json"
nix eval --offline --no-update-lock-file --json "path:$PWD#homeConfigurations.notes.config.office.manifest" >"$OFFICE_MANIFEST"
admit() {
  bun --no-install --no-env-file /src/nix/helper/main.ts policy admit ".#$1" --json >"/out/$1.json"
}
admit notes || { cat /out/notes.json; fail "notes admission"; }
jq -e '.ok and .tools.ripgrep.status=="stock" and ([.paths[] | select(.path|contains("https://"))] | length == 0)' /out/notes.json
pass "actual admission: minimal notes passes with no catalog veto"
admit cpu || { cat /out/cpu.json; fail "CPU admission"; }
jq -e '.ok and .tools.baku.status=="admitted" and any(.paths[]; .path=="profile cpu" and (.evidence.leaves | length)==2)' /out/cpu.json
pass "CPU selects two approved releases and no HIP edges"
for name in aws gpu hidden; do
  if admit "$name"; then fail "admitted $name"; fi
  jq '.reasons' "/out/$name.json"
done
jq -e '.tools["aws-cli"].status=="refused" and any(.paths[]; .path=="profile aws" and (.evidence.leaves | length)==1) and any(.reasons[]; contains("awscli.amazonaws.com") and contains("no approved source checksum verifier"))' /out/aws.json
jq -e '.tools.baku.status=="refused" and any(.paths[]; .path=="profile gpu" and (.evidence.leaves | length)==9) and ([.reasons[]|select(contains("AMD signing key needs independent validation"))]|length)==6' /out/gpu.json
jq -e 'any(.reasons[]; contains("undeclared or changed fixed output"))' /out/hidden.json
pass "same lock: AWS and WSL HIP lack authority; undeclared transitive home.packages fetch refused"
