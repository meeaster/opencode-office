{ config, lib, pkgs, ... }:
let
  cfg = config.office.bloodshot;
  runner = import ./run.nix { inherit pkgs lib blood; inherit (cfg) wslGpu; };
  version = "0.1.1";
  releases = lib.importJSON ../../policy/releases.json;
  base = "https://github.com/anomalyco/bloodshot/releases/download/v${version}";
  release = releases."${base}/bloodshot-${version}-linux-x64.tar.gz";
  source = releases."${base}/bloodshot-source-${version}.tar.gz";
  blood = config.office.tools.blood.package;
  workspace = pkgs.runCommand "bloodshot-workspace-${version}" {
    nativeBuildInputs = [ pkgs.rsync pkgs.patch ];
  } ''
    mkdir "$out"
    tar xzf ${pkgs.fetchurl { inherit (source) url; sha256 = source.hash; }} -C "$out" --strip-components=1
    cd "$out"
    test "$(cat scripts/BLOOD_SHA)" = "${blood.rev}"
    # Reuse upstream's package selection and filtering without its downloads.
    sed '/^download() {/,$d' scripts/install-toolchain.sh > scripts/stage.sh
    # rsync -a would preserve read-only store modes before the filtering step.
    substituteInPlace scripts/stage.sh --replace-fail 'rsync -a ' 'rsync -a --chmod=u+w '
    echo 'stage_packages_from_src ${blood}/share/blood/${blood.version} pkg' >>scripts/stage.sh
    bash scripts/stage.sh
    rm scripts/stage.sh
    ${lib.optionalString cfg.wslGpu "patch -p1 < ${./wsl.patch}"}
    test -s pkg/abi/package.blood
    test -x scripts/bloodshot
  '';
  skill = pkgs.runCommand "bloodshot-skill-${version}" {} ''
    cp -R ${workspace}/skills/bloodshot "$out"
    chmod -R u+w "$out"
    cd "$out"
    # Keep repository links usable when agents load the skill on its own.
    repo=https://github.com/anomalyco/bloodshot/blob/v${version}
    sed -i "s|](\.\./\.\./|]($repo/|g" SKILL.md
    sed -i "s|](\.\./\.\./\.\./|]($repo/|g" references/*.md
    sed -i '/^# Bloodshot$/r ${./office.md}' SKILL.md
    substituteInPlace SKILL.md --replace-fail 'Run `./scripts/bloodshot setup`' \
      'Office: run `bloodshot-new NEW-DIRECTORY` for a writable project with the compiler and packages already provided. Skip setup. Run the shot calculator'
    substituteInPlace scripts/shot --replace-fail 'ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"' 'ROOT="$PWD"'
  '';
  new = pkgs.writeShellApplication {
    name = "bloodshot-new";
    runtimeInputs = [ pkgs.coreutils ];
    text = ''
      if [[ $# != 1 ]]; then echo 'usage: bloodshot-new NEW-DIRECTORY' >&2; exit 2; fi
      mkdir -- "$1"
      cp -R -- ${workspace}/. "$1/"
      chmod -R u+w -- "$1"
    '';
  };
  stock = pkgs.stdenvNoCC.mkDerivation {
    pname = "bloodshot";
    inherit version;
    passthru.provenance = release;
    src = pkgs.fetchurl { inherit (release) url; sha256 = release.hash; };
    nativeBuildInputs = [ pkgs.openssl pkgs.autoPatchelfHook ];
    buildInputs = with pkgs; [
      stdenv.cc.cc.lib wayland libxkbcommon libxcb harfbuzz fontconfig freetype
      libGLU fribidi libexif cairo ffmpeg_8.lib zlib libpng
    ];
    # Verify the signed archive digest before extracting the standalone CLI.
    unpackPhase = ''
      echo MCowBQYDK2VwAyEADoTMBoPWXhP5a4iUct2A9AMmT5CtHwMiD+sE/iui2Wg= | base64 -d > key.der
      echo BV5/MoJjodri7PIazMIMkqUOeo2zpM4eFRQthLUtHkk0d+gcssR/essMZPl53yWOFbx11AGZDe5HpQKXkK5zBg== | base64 -d > signature
      printf 'anomaly.bloodshot.linux-artifact.v1\n%s\n' '${release.hash}' > message
      openssl pkeyutl -verify -rawin -pubin -keyform DER -inkey key.der -in message -sigfile signature
      tar -xzf "$src" -- bloodshot
    '';
    installPhase = ''install -Dm755 bloodshot "$out/bin/bloodshot"'';
    meta.platforms = [ "x86_64-linux" ];
  };
in {
  options.office.bloodshot.enable = lib.mkEnableOption "Bloodshot standalone film CLI";
  options.office.bloodshot.wslGpu = lib.mkEnableOption "experimental Dozen Vulkan adapters in new Bloodshot workspaces";
  options.office.bloodshot.zeroDay = lib.mkEnableOption "zero-hour admission for the reviewed bloodshot binary and matching source";
  config = lib.mkMerge [
    (lib.mkIf cfg.zeroDay {
      office.policy.zeroDayBundles.bloodshot = [ release.url source.url ];
    })
    (lib.mkIf cfg.enable {
      office.blood.enable = true;
      home.packages = [ new runner ];
      office.agent.skills.bloodshot.source = "${skill}";
      office.tools.bloodshot = {
        inherit stock;
        minAgeHours = lib.mkIf cfg.zeroDay 0;
        companions = [ source ];
        bins = [ "bloodshot" ];
        floors.bloodshot = version;
      };
      office.checks.bloodshot = ''${config.office.tools.bloodshot.executables.bloodshot} --version'';
    })
  ];
}
