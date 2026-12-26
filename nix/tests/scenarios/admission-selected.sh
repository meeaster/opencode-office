# Self-hosted public fixture: same real HM and nixpkgs lock, no artificial Git clocks.
mkdir candidate
cp -R /src/{flake.nix,flake.lock,nix,packages} candidate/
cd candidate
sed -i '/^      overlays.default/i\
      homeConfigurations = let mk = mod: self.lib.mkOffice { inputs = { inherit self; }; modules = [ ./nix/template/office.nix mod ]; }; in {\
        notes = mk ./nix/presets/notes.nix;\
        wrapper = mk ({ pkgs, ... }: { office.catalog = [ "jq" ]; office.tools.jq.package = pkgs.callPackage ./nix/examples/personal/packages/jq.nix {}; });\
        bot = self.lib.mkOffice { inputs = { inherit self; }; modules = [ self.homeModules.cloud-bot {\
          home.stateVersion = "26.11";\
          office = { name = "bot"; catalog = [ "node" "jq" ]; scratch.enable = true;\
            toolsLock = ./nix/tests/fixtures/n3/new.json;\
            opencode.server.passwordSecret = "server"; secrets.server.path = "/run/password"; };\
        } ]; };\
        stock = mk { office.shell.enable = true; office.browser = { enable = true; browse = false; }; };\
        falseStock = mk ({ pkgs, ... }: { office.manifest.acquisitions.chromium = { source = "nixpkgs"; inherit (pkgs.chromium) version; dependencies = []; }; });\
        recursive = mk ({ pkgs, ... }: { home.file."hidden".source = pkgs.zsh-fast-syntax-highlighting.src; });\
        aws = mk { office.aws.enable = true; office.catalog = [ "ripgrep" ]; };\
        cpu = mk ({ config, ... }: { office.baku.enable = true; home.file."style-pack".source = config.office.agent.skills.style-pack.source; });\
        gpu = mk ({ config, ... }: { office.baku = { enable = true; wslHip = true; }; home.file."style-pack".source = config.office.agent.skills.style-pack.source; });\
        hidden = mk ({ pkgs, ... }: { home.packages = [ (pkgs.runCommand "hidden" { src = pkgs.fetchurl { url = "https://example.invalid/hidden"; hash = "sha256-gfVzwqCs5wz7l6pNAUwXy9YFywTLrQmtvHqvnAl5ro4="; }; } "touch $out") ]; });\
      };' flake.nix
git init -q; commit reviewed
export OFFICE_MANIFEST="$HOME/trusted.json"
nix eval --offline --no-update-lock-file --json "path:$PWD#homeConfigurations.notes.config.office.manifest" >"$OFFICE_MANIFEST"
helper=$(nix build --no-update-lock-file --no-link --print-out-paths /src#checks.x86_64-linux.empty)/home-path/bin/office
admit() {
  "$helper" policy admit ".#$1" --json >"/out/$1.json"
}
admit notes || { cat /out/notes.json; fail "notes admission"; }
jq -e '.ok and .tools.ripgrep.status=="stock" and ([.paths[] | select(.path|contains("https://"))] | length == 0)' /out/notes.json
pass "actual admission: minimal notes passes with no catalog veto"
admit wrapper || { jq .reasons /out/wrapper.json; fail "configured jq"; }
jq -e '.ok and .tools.jq.status=="admitted" and .tools.jq.source=="configured"' /out/wrapper.json
nix eval --offline --json .#homeConfigurations.wrapper.config.office.manifest >"$HOME/wrapper.json"
OFFICE_MANIFEST="$HOME/wrapper.json" bun --no-install /src/nix/helper/main.ts status --json |
  jq -e '.tools.jq | .source=="configured" and .reason=="managed by the configured package"'
pass "configured jq admitted and reported without a stock claim"
admit cpu || { cat /out/cpu.json; fail "CPU admission"; }
jq -e '.ok and .tools.baku.status=="admitted" and
  any(.paths[]; .path=="profile cpu" and .evidence.outPath) and
  ([.paths[] | select(.path|contains("https://")) | .evidence.kind] | sort)==["forge-event","github-release-api-time"]' /out/cpu.json
pass "CPU selects approved releases and no HIP edges"
admit stock || { jq .reasons /out/stock.json; fail "shell and browser admission"; }
jq -e '.ok and .tools.bat.status=="stock" and .tools["agent-browser"].status=="admitted" and
  ([.paths[]|select(.classes==["signed-cache"] and (.path|endswith("(nixpkgs)")))|.path|split(" ")[0]]|sort)==["chromium","shell-font"] and
  any(.paths[]; (.path|contains("fdellwing/zsh-bat/")) and .evidence.kind=="forge-event") and
  any(.paths[]; .path=="profile stock" and .evidence.outPath)' /out/stock.json
pass "stock Chromium and shell font and real browser release admitted"
admit aws
admit gpu
for name in hidden recursive; do
  admit "$name" || { jq .reasons "/out/$name.json"; fail "$name admission"; }
  jq -e --arg name "$name" '.ok and any(.paths[]; .path=="profile \($name)" and .evidence.outPath) and
    all(.paths[]; (.classes|index("staged"))==null)' "/out/$name.json"
done
if admit falseStock; then fail "admitted false stock metadata"; fi
jq -e 'any(.reasons[]; contains("false stock claim"))' /out/falseStock.json
pass "unreviewed closure downloads do not block admission; false stock metadata refused"
jq -e '.tools.ripgrep.status=="stock" and .tools["aws-cli"].status=="admitted" and any(.paths[]; .path=="profile aws" and .evidence.outPath) and any(.paths[]; (.path|contains("awscli.amazonaws.com")) and .evidence.kind=="upstream-publication")' /out/aws.json
jq -e '.tools.baku.status=="admitted" and any(.paths[]; .path=="profile gpu" and .evidence.outPath) and ([.paths[]|select((.path|contains("https://repo.radeon.com/")) and .evidence.kind=="upstream-publication")]|length)==6' /out/gpu.json
pass "same lock: AWS and WSL HIP admitted; hidden home.packages fetch out of scope"
admit bot || { jq .reasons /out/bot.json; fail "cloud bot admission"; }
jq -e --slurpfile lock nix/tests/fixtures/n3/new.json '.ok and .tools.opencode.status=="admitted" and
  any(.paths[]; .path=="profile bot" and .evidence.outPath) and
  [.paths[]|select(.classes|index("staged"))|.path]==[$lock[0].tools.opencode.systems["x86_64-linux"].url]' /out/bot.json
pass "cloud bot admitted with its exact publisher lock"
