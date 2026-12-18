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
jq -e '.ok and .tools.baku.status=="admitted" and any(.paths[]; .path=="profile cpu" and (.evidence.leaves | length)==2)' /out/cpu.json
pass "CPU selects two approved releases and no HIP edges"
admit stock || { jq .reasons /out/stock.json; fail "shell and browser admission"; }
jq -e '.ok and .tools.bat.status=="stock" and .tools["agent-browser"].status=="admitted" and
  ([.paths[]|select(.classes==["signed-cache"] and (.path|endswith("(nixpkgs)")))|.path|split(" ")[0]]|sort)==["chromium","shell-font"] and
  any(.paths[]; .path=="profile stock" and any(.evidence.leaves[]; .drv|endswith("-zsh-bat.tar.gz.drv")))' /out/stock.json
pass "stock Chromium and shell font, named zsh archive and real browser release admitted"
admit aws
admit gpu
for name in hidden falseStock recursive; do
  if admit "$name"; then fail "admitted $name"; fi
  jq '.reasons' "/out/$name.json"
done
jq -e 'any(.reasons[]; contains("false stock claim"))' /out/falseStock.json
jq -e 'any(.reasons[]; contains("unsupported fixed output"))' /out/recursive.json
pass "false stock metadata and direct recursive stock source refused"
jq -e '.tools.ripgrep.status=="stock" and .tools["aws-cli"].status=="admitted" and any(.paths[]; .path=="profile aws" and (.evidence.leaves | length)==1) and any(.paths[]; (.path|contains("awscli.amazonaws.com")) and .evidence.kind=="upstream-publication")' /out/aws.json
jq -e '.tools.baku.status=="admitted" and any(.paths[]; .path=="profile gpu" and (.evidence.leaves | length)==9) and ([.paths[]|select((.path|contains("https://repo.radeon.com/")) and .evidence.kind=="upstream-publication")]|length)==6' /out/gpu.json
jq -e 'any(.reasons[]; contains("undeclared or changed fixed output"))' /out/hidden.json
pass "same lock: AWS and WSL HIP admitted; undeclared transitive home.packages fetch refused"
admit bot || { jq .reasons /out/bot.json; fail "cloud bot admission"; }
jq -e '.ok and .tools.opencode.status=="admitted" and any(.paths[]; .path=="profile bot" and (.evidence.leaves|length)==1)' /out/bot.json
mv /out/bot.json /out/approved-bot.json
sed -i 's/"zsh-bat.tar.gz"/"other.tar.gz"/g' nix/modules/shell/default.nix nix/policy/releases.json
commit renamed
mv /out/stock.json /out/approved-stock.json
if admit stock; then fail "candidate supplied fetch name"; fi
jq -e 'any(.reasons[]; contains("undeclared or changed fixed output") and contains("other.tar.gz"))' /out/stock.json
pass "candidate cannot change the controller's reviewed archive name"
mv nix/lib/bot-locales.nix nix/lib/original.nix
cat >nix/lib/bot-locales.nix <<'NIX'
pkgs: pkgs.runCommand "glibc-locales" {
  inherit (pkgs.glibcLocales) version;
  locales = import ./original.nix pkgs;
  src = pkgs.fetchurl { url = "https://example.invalid/bot"; hash = pkgs.lib.fakeHash; };
} "ln -s $locales $out"
NIX
commit hidden
if admit bot; then fail "candidate supplied locale recipe"; fi
jq .reasons /out/bot.json
jq -e 'any(.reasons[]; contains("undeclared or changed fixed output") and contains("https://example.invalid/bot"))' /out/bot.json
pass "cloud bot admitted; hidden fetch in candidate locale recipe refused"
