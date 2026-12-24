{ config, lib, pkgs, ... }:
let
  inherit (lib) mkOption types;
  cfg = config.office.browser;
  profiles = lib.replaceStrings [" " "\t" "\n"] ["" "" ""] cfg.agentBrowserTools;
  fixedAgent = import ./agent.nix { inherit pkgs; inherit (config) office; };
  inherit (fixedAgent) chrome;
  agent = config.office.tools.agent-browser.executables.agent-browser;
  browse = config.office.tools.browse.executables.browse;
  fixedBrowse = pkgs.stdenvNoCC.mkDerivation rec {
    pname = "browse";
    version = "0.4.0";
    passthru.provenance = rec {
      source = "upstream-release";
      inherit version;
      releaseDate = "2026-12-09T12:43:15Z";
      sha256 = "794dfc54b686a5f23fdaac9e36e334301335ec9f2ba29f08d4b3eb5ba34bf689";
      url = "https://anoma.ly/release/browse/files/${sha256}/opencode-browse-linux-x64-baseline-musl-${version}.tgz";
    };
    src = pkgs.fetchurl { inherit (passthru.provenance) url sha256; };
    nativeBuildInputs = [ pkgs.makeWrapper ];
    installPhase = ''
      install -Dm755 bin/browse "$out/bin/browse"
      wrapProgram "$out/bin/browse" --set OPENCODE_BROWSER_AUTO_UPDATE 0 --set OPENCODE_BROWSER_UPDATE_CHECK 0
    '';
  };
  skill = pkgs.writeTextDir "SKILL.md" ((lib.replaceStrings
    [ "~/.local/bin/browse" ]
    [ (if cfg.browse then browse else "browse (disabled)") ]
    (builtins.readFile ../../../packages/browser/skills/browser-automation/SKILL.md)) + ''

    ## This session's servers

    - agent-browser: ${if profiles == "" then "MCP disabled" else "profiles ${profiles}"}; executable ${chrome}.
    - Browse (user Chrome): ${if cfg.browse then "pair once with ${browse} pair" else "disabled"}.
  '');
  # Registration may compile the bridge locally but must never call the vendor installer.
  registration = pkgs.runCommand "office-deadbolt-registration" {} ''
    mkdir "$out"
    cp ${../../../packages/browser/scripts/DeadboltWsl.cs} "$out/DeadboltWsl.cs"
    substitute ${../../../packages/browser/scripts/deadbolt.py} "$out/deadbolt.py" \
      --replace-fail 'host = native_extension(cli, extension, install)' 'host = native_extension(cli, extension, False)'
  '';
  bridge = pkgs.writeShellScriptBin "office-deadbolt" ''
    case ''${1:-} in
      check) action=check ;;
      register) action=install ;;
      *) echo "blocked: Windows Deadbolt installer; use register with an installed CLI and extension" >&2; exit 1 ;;
    esac
    set -eu
    export PATH=${lib.makeBinPath [ pkgs.coreutils pkgs.curl pkgs.bash ]}:/usr/bin
    [[ -e /proc/sys/fs/binfmt_misc/WSLInterop ]] || { echo "Deadbolt requires WSL interop" >&2; exit 1; }
    [[ -x "$HOME/.local/bin/deadbolt" ]] || { echo "Install the Windows user's WSL Deadbolt CLI first" >&2; exit 1; }
    exec ${pkgs.python3}/bin/python3 -I ${registration}/deadbolt.py "$action"
  '';
in {
  options.office.browser = {
    enable = lib.mkEnableOption "agent-browser and browser automation";
    agentBrowserTools = mkOption { type = types.str; default = "core"; };
    browse = mkOption { type = types.bool; default = true; };
    systemChrome = lib.mkEnableOption "host-managed Google Chrome Stable";
    deadbolt = lib.mkEnableOption "Windows Chrome native messaging bridge";
  };
  config = lib.mkIf cfg.enable {
    office.manifest.acquisitions.chromium = lib.mkIf (!cfg.systemChrome) {
      source = "nixpkgs"; inherit (pkgs.chromium) version;
    };
    office.tools.agent-browser = { stock = fixedAgent.package; bins = [ "agent-browser" ]; floors.browser = "0.43.0"; };
    office.tools.browse = lib.mkIf cfg.browse { stock = fixedBrowse; bins = [ "browse" ]; floors.browser = "0.4.0"; };
    office.agent.skills.browser-automation.source = skill;
    office.agent.mcp.agent-browser = lib.mkIf (profiles != "") {
      command = [ agent "mcp" "--tools" profiles ];
    };
    office.agent.mcp.browse = lib.mkIf cfg.browse { command = [ browse "mcp" ]; };
    home.packages = lib.optional cfg.deadbolt bridge;
    office.manifest.ownerInstalled = {
      chrome = lib.mkIf cfg.systemChrome chrome;
      deadbolt = lib.mkIf cfg.deadbolt "${config.home.homeDirectory}/.local/bin/deadbolt";
    };
    office.checks.browser = ''
      ${agent} --version
      [[ -x ${chrome} ]] || { echo "Missing ${chrome}" >&2; exit 1; }
      ${lib.optionalString cfg.browse "${browse} --version"}
      ${lib.optionalString cfg.deadbolt "${bridge}/bin/office-deadbolt check"}
    '';
  };
}
