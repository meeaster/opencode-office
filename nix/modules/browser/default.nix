{ config, lib, pkgs, ... }:
let
  inherit (lib) mkOption types;
  cfg = config.office.browser;
  profiles = lib.replaceStrings [" " "\t" "\n"] ["" "" ""] cfg.agentBrowserTools;
  chrome = if cfg.systemChrome then "/usr/bin/google-chrome-stable" else "${pkgs.chromium}/bin/chromium";
  agent = pkgs.stdenvNoCC.mkDerivation rec {
    pname = "agent-browser";
    version = "0.43.0";
    passthru.provenance = {
      source = "upstream-release";
      inherit version;
      releaseDate = "2026-11-12T23:09:31Z";
      url = "https://github.com/vercel-labs/agent-browser/releases/download/v${version}/agent-browser-linux-x64";
      sha256 = "8e69c9fb662514c9cf36e4911e94e913742ba066e55102486350e049dd847612";
    };
    src = pkgs.fetchurl { inherit (passthru.provenance) url sha256; };
    dontUnpack = true;
    nativeBuildInputs = [ pkgs.autoPatchelfHook pkgs.makeWrapper ];
    buildInputs = [ pkgs.stdenv.cc.cc.lib pkgs.openssl ];
    installPhase = ''
      install -Dm755 "$src" "$out/bin/agent-browser"
      wrapProgram "$out/bin/agent-browser" --set AGENT_BROWSER_EXECUTABLE_PATH ${chrome}
    '';
  };
  browse = pkgs.stdenvNoCC.mkDerivation rec {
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
    [ (if cfg.browse then "${browse}/bin/browse" else "browse (disabled)") ]
    (builtins.readFile ../../../packages/browser/skills/browser-automation/SKILL.md)) + ''

    ## This session's servers

    - agent-browser: ${if profiles == "" then "MCP disabled" else "profiles ${profiles}"}; executable ${chrome}.
    - Browse (user Chrome): ${if cfg.browse then "pair once with ${browse}/bin/browse pair" else "disabled"}.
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
    office.tools.agent-browser = { package = agent; bins = [ "agent-browser" ]; floors.browser = "0.43.0"; };
    office.tools.browse = lib.mkIf cfg.browse { package = browse; bins = [ "browse" ]; floors.browser = "0.4.0"; };
    office.agent.skills.browser-automation.source = skill;
    office.agent.mcp.agent-browser = lib.mkIf (profiles != "") {
      command = [ "${agent}/bin/agent-browser" "mcp" "--tools" profiles ];
    };
    office.agent.mcp.browse = lib.mkIf cfg.browse { command = [ "${browse}/bin/browse" "mcp" ]; };
    home.packages = lib.optional cfg.deadbolt bridge;
    office.manifest.ownerInstalled = {
      chrome = lib.mkIf cfg.systemChrome chrome;
      deadbolt = lib.mkIf cfg.deadbolt "${config.home.homeDirectory}/.local/bin/deadbolt";
    };
    office.checks.browser = ''
      ${agent}/bin/agent-browser --version
      [[ -x ${chrome} ]] || { echo "Missing ${chrome}" >&2; exit 1; }
      ${lib.optionalString cfg.browse "${browse}/bin/browse --version"}
      ${lib.optionalString cfg.deadbolt "${bridge}/bin/office-deadbolt check"}
    '';
  };
}
