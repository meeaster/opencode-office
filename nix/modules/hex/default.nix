{ config, lib, pkgs, ... }:
let
  cfg = config.office.hex;
  launcher = pkgs.writeShellScriptBin "hex" ''
    model=false
    for arg in "$@"; do
      if [[ $arg == model ]]; then model=true; fi
      if [[ $model == true && ( $arg == install || $arg == download || $arg == pull ) ]]; then echo "blocked: Hex model installation" >&2; exit 1; fi
    done
    export PATH=${pkgs.coreutils}/bin:/usr/bin
    ${if cfg.executable == null then ''
      exec ${pkgs.bash}/bin/bash ${../../../packages/hex/bin/hex} "$@"
    '' else ''
      exec ${lib.escapeShellArg cfg.executable} "$@"
    ''}
  '';
  manage = pkgs.writeShellScriptBin "office-hex" ''
    set -euo pipefail
    hex=${launcher}/bin/hex
    case ''${1:-} in
      apply|check) ;;
      *) echo "usage: office-hex apply|check" >&2; exit 2 ;;
    esac
    ${lib.optionalString cfg.opencodeInWsl ''
      if [[ $1 == apply ]]; then
        "$hex" labs on opencode-in-wsl
      else
        labs=$("$hex" labs list)
        if [[ ! $labs =~ (^|$'\n')opencode-in-wsl[[:space:]]+(on|off)($|[[:space:]]) ]]; then
          echo "Hex: missing opencode-in-wsl Labs switch; update Hex" >&2; exit 1
        fi
        [[ ''${BASH_REMATCH[2]} == on ]] || { echo "Hex: opencode-in-wsl is off" >&2; exit 1; }
      fi
    ''}
    ${lib.optionalString (cfg.model != null) ''
      model=${lib.escapeShellArg cfg.model}
      selected=$("$hex" model list --json | ${pkgs.jq}/bin/jq -er --arg id "$model" '
        if .status != "models" or (.models | type) != "array" then error("invalid Hex model list")
        elif any(.models[]; .id == $id) then ([.models[] | select(.selected == true)][0].id // "none")
        else error("Hex has no model " + $id) end')
      if [[ $selected != "$model" ]]; then
        if [[ $1 == apply ]]; then
          echo "blocked: Hex model installation" >&2; exit 1
        else
          echo "Hex: selected model $selected, expected $model; install outside Office first" >&2; exit 1
        fi
      fi
    ''}
    ${lib.optionalString (!cfg.opencodeInWsl && cfg.model == null) ''"$hex" --version''}
  '';
in {
  options.office.hex = {
    enable = lib.mkEnableOption "Hex for Windows";
    opencodeInWsl = lib.mkOption { type = lib.types.bool; default = true; };
    mcp = lib.mkOption { type = lib.types.bool; default = true; };
    model = lib.mkOption { type = lib.types.nullOr (lib.types.strMatching "[a-zA-Z0-9_][a-zA-Z0-9_.-]*"); default = null; };
    executable = lib.mkOption { type = lib.types.nullOr (lib.types.strMatching "/.+"); default = null; };
  };
  config = lib.mkIf cfg.enable {
    home.packages = [ launcher manage ];
    office.machine.manage = true;
    office.manifest.hex = { inherit (cfg) model opencodeInWsl mcp; executable = "${launcher}/bin/hex"; };
    office.agent.skills.hex.source = ../../../packages/hex/skills/hex;
    office.agent.mcp.hex = lib.mkIf cfg.mcp { command = [ "${launcher}/bin/hex" "mcp" ]; };
    office.checks.hex = "${manage}/bin/office-hex check";
  };
}
