{ config, lib, pkgs, ... }:
let
  o = config.office;
  cfg = o.desktop;
  inherit (lib) mkOption types escapeShellArg;
  workspace = import ./workspace.nix { inherit pkgs lib cfg; };
  xwin = pkgs.stdenvNoCC.mkDerivation rec {
    pname = "cargo-xwin";
    version = "0.24.2";
    passthru.provenance = {
      source = "upstream-release";
      inherit version;
      releaseDate = "2026-11-26T12:01:36Z";
      url = "https://github.com/rust-cross/cargo-xwin/releases/download/v${version}/cargo-xwin-v${version}.x86_64-unknown-linux-musl.tar.gz";
      sha256 = "b17075336a26dbbb11e6ad02c91b198da175f2fab7e252ca60cce532ab61337d";
      dependencies = workspace.provenance;
    };
    src = pkgs.fetchurl { inherit (passthru.provenance) url sha256; };
    dontUnpack = true;
    installPhase = ''
      tar xzf "$src"
      install -Dm755 "$(find . -name cargo-xwin -type f)" "$out/bin/cargo-xwin"
    '';
  };
  data = "${o.stateDir}/desktop";
  connection = "${data}/connection.json";
  settings = (pkgs.formats.json {}).generate "desktop.json" {
    inherit data connection;
    runtime = "${./server.mjs}";
    pages = "${workspace}";
    office = { inherit (o) name dir stateDir; };
    inherit (cfg) port;
    tools = lib.mapAttrs (_: t: {
      version = lib.getVersion t.package;
      inherit (t) provenance;
      bins = lib.genAttrs t.bins (bin: "${lib.getBin t.package}/bin/${bin}");
    }) o.tools;
    apis = lib.mapAttrs (_: path: "${path}") cfg.apis;
  };
  bun = "${pkgs.bun}/bin/bun --no-install --no-env-file --config=/dev/null";
  serve = pkgs.writeShellScript "office-desktop-serve" ''
    set -eu
    umask 077
    export PATH=${lib.makeBinPath [ pkgs.coreutils pkgs.bash pkgs.gitMinimal ]}
    cd /
    exec ${bun} ${./server.mjs} ${settings}
  '';
  ready = pkgs.writeShellScript "office-desktop-ready" ''
    set -euo pipefail
    ${pkgs.curl}/bin/curl --fail --silent --show-error --noproxy '*' --max-time 3 \
      --retry "''${1:-0}" --retry-connrefused --retry-delay 1 http://127.0.0.1:${toString cfg.port}/health |
      ${pkgs.jq}/bin/jq -e --arg pid "''${MAINPID:-}" '
        .office == "${o.name}" and .generation == "${settings}" and
        ($pid == "" or (.launcher | tostring) == $pid)' >/dev/null ||
      { echo "Desktop API offline, wrong process or pending upgrade" >&2; exit 1; }
  '';
  command = pkgs.writeShellScriptBin "office-desktop" ''
    set -euo pipefail
    umask 077
    data=${escapeShellArg data}
    export PATH=${lib.makeBinPath [ xwin pkgs.clang pkgs.lld pkgs.llvm pkgs.coreutils pkgs.gitMinimal ]}:"$PATH"
    case ''${1:-} in
      workspace) echo ${workspace}; exit ;;
      serve) exec ${serve} ;;
      check) exec ${ready} ;;
      build|open|uninstall) ;;
      *) echo "usage: office-desktop workspace|build|open|serve|check|uninstall" >&2; exit 2 ;;
    esac
    [[ -e /proc/sys/fs/binfmt_misc/WSLInterop ]] || { echo "Desktop requires Windows and WSL interop" >&2; exit 1; }
    action=$1
    if [[ $action == build ]]; then
      "$0" check
      [[ -s "$data/Cargo.lock" && -d ''${XWIN_MSVC_SYSROOT:-/nonexistent} ]] ||
        { echo "Prepare $data/Cargo.lock and XWIN_MSVC_SYSROOT first" >&2; exit 1; }
      stage=$(mktemp -d "$data/build.XXXXXXXX")
      trap 'rm -rf -- "$stage"' EXIT
      cp -R ${workspace}/app "$stage/app"
      chmod -R u+w "$stage/app"
      ln -s ${workspace}/rune "$stage/rune"
      cp "$data/Cargo.lock" "$stage/app/"
      cd "$stage/app"
      XWIN_CROSS_COMPILER=clang CARGO_TARGET_DIR="$data/target" CARGO_NET_OFFLINE=true cargo xwin rustc --frozen --target x86_64-pc-windows-msvc \
        -j8 --bin office-desktop -- -C link-arg=/STACK:16777216
      action=install
    fi
    cd /
    ${bun} ${./command.mjs} ${settings} ${../../../packages/desktop/build-windows.ts} "$action"
  '';
  contribution = mkOption { type = types.attrsOf types.path; default = {}; };
in {
  options.office.desktop = {
    enable = lib.mkEnableOption "Office Desktop";
    systemd = mkOption { type = types.package; default = pkgs.systemd; };
    port = mkOption { type = types.ints.between 1 65535; default = 47831; };
    runeSource = mkOption { type = types.nullOr types.path; default = null; };
    pages = contribution;
    apis = contribution;
  };
  config = lib.mkIf cfg.enable {
    assertions = [{
      assertion = lib.all (id: builtins.match "[a-z0-9][a-z0-9-]*" id != null) (lib.attrNames (cfg.pages // cfg.apis));
      message = "office.desktop: Rune API IDs require lowercase letters, digits and non-leading hyphens";
    }];
    office.desktop.pages.office = ../../../packages/office/desktop/ui;
    office.desktop.apis.office = ./packages.mjs;
    office.tools.cargo-xwin = { package = xwin; bins = [ "cargo-xwin" ]; floors.desktop = "0.24.2"; };
    office.agent.skills.office-desktop.source = ../../../packages/desktop/skills/office-desktop;
    office.agent.instructions.desktop = "Use office-desktop and docs/nix/windows.md for Nix builds, API contributions and paths instead of the legacy package registration instructions.";
    home.packages = [ command ];
    office.manifest.acquisitions = lib.mkIf
      (lib.any (name: cfg.apis ? ${name}) [ "github" "atlassian" "knowledge" "workflows" "opencode" ])
      (lib.mapAttrs' (_: pin: lib.nameValuePair ("desktop-" + pin.name) {
        inherit (pin) source version url releaseDate;
        hash = pin.integrity;
      }) (lib.mapAttrs (_: p: (lib.importJSON ../../policy/ledger.json).${p.resolved})
        (removeAttrs (lib.importJSON ./runtime/package-lock.json).packages [ "" ])));
    office.manifest.desktop = {
      inherit connection;
      inherit (cfg) port;
      workspace = "${workspace}";
      pages = lib.attrNames cfg.pages;
      apis = lib.attrNames cfg.apis;
    };
    office.checks.desktop = "${command}/bin/office-desktop check";
    office.services.desktop.unit = "${pkgs.writeText "office-${o.name}-desktop.service" ''
      [Unit]
      Description=Office Desktop ${o.name}
      [Service]
      Type=exec
      ExecStart=${serve}
      ExecStartPost=${ready} 10
      UMask=0077
      Restart=on-failure
      RestartSec=5
      [Install]
      WantedBy=default.target
    ''}";
  };
}
