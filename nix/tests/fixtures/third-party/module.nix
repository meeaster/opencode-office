{ pkgs, lib, config, ... }:
let
  version = "1.0";
  tool = (pkgs.writeShellScriptBin "ticker" "echo ${version}") // { inherit version; };
  mcp = pkgs.writeShellScript "ticker-mcp" ''
    export PATH=${lib.makeBinPath [ pkgs.jq ]}
    ${builtins.readFile ./mcp.sh}
  '';
in {
  options.office.ticker.enable = lib.mkEnableOption "ticker";
  config = lib.mkIf config.office.ticker.enable {
    office.tools.ticker = {
      package = tool;
      floors.ticker = "1";
      bins = [ "ticker" ];
      provenance = { source = "local"; inherit version; };
    };
    office.agent.skills.ticker.source = ./skill;
    office.agent.instructions.ticker = "Use ticker for version information.";
    office.agent.mcp.ticker.command = [ "${mcp}" ];
    office.agent.plugins."example.ticker".opencode = {
      source = ./plugin;
      options = { inherit version; };
    };
    office.checks.ticker = ''test "$(${tool}/bin/ticker)" = ${version}'';
  };
}
