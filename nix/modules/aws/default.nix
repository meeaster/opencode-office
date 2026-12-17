{ config, lib, pkgs, options, ... }:
let
  inherit (lib) mkOption types;
  cfg = config.office.aws;
  tools = import ./tools.nix { inherit pkgs lib; };
  tool = bin: { package = lib.mkDefault tools.${bin}; bins = [ bin ]; floors.aws = tools.${bin}.version; };
  raw = builtins.readFile ../../../packages/aws/compose.yaml;
  socket = "      - /var/run/docker.sock:/var/run/docker.sock";
in {
  options.office.aws = {
    enable = lib.mkEnableOption "AWS CLI";
    sam = lib.mkEnableOption "SAM";
    cdk = lib.mkEnableOption "CDK";
    emulator = lib.mkEnableOption "Floci";
    dockerSocket = lib.mkEnableOption "give Floci control of the host Docker engine";
    sourceReference = mkOption { type = types.bool; default = true; };
    port = mkOption { type = types.port; default = 4566; };
    uiPort = mkOption { type = types.port; default = 4500; };
    storage = mkOption { type = types.enum [ "memory" "hybrid" "persistent" "wal" ]; default = "memory"; };
  };
  config = lib.mkIf cfg.enable (lib.mkMerge ([
    {
      office.tools.aws-cli = tool "aws";
      office.tools.aws-sam-cli = lib.mkIf cfg.sam (tool "sam");
      office.tools.aws-cdk = lib.mkIf cfg.cdk (tool "cdk");
    }
    (lib.mkIf cfg.emulator {
      office.compose.enable = lib.mkDefault true;
      office.compose.services.floci = {
        source = pkgs.writeText "floci.yaml" (if cfg.dockerSocket then raw else lib.replaceStrings [ socket ] [ "" ] raw);
        environment = {
          FLOCI_PORT = toString cfg.port;
          FLOCI_UI_PORT = toString cfg.uiPort;
          FLOCI_STORAGE = cfg.storage;
        };
        spawnLabel = if cfg.dockerSocket then "floci_namespace=office-${config.office.name}-floci" else null;
      };
      office.agent.skills.floci.source = ../../../packages/aws/skills/floci;
      office.agent.instructions.floci = "Target Floci explicitly at http://localhost.floci.io:${toString cfg.port}; console http://floci.localhost:${toString cfg.uiPort}; storage ${cfg.storage}.";
    })
  ] ++ lib.optional (options.office ? workspace.references) (lib.mkIf (cfg.emulator && cfg.sourceReference) {
    office.workspace.references.floci = { url = "https://github.com/floci-io/floci.git"; ref = "main"; };
  })));
}