{ config, lib, ... }:
let
  inherit (lib) mkOption types;
  cfg = config.office.transcription;
  names = lib.attrNames cfg.providers;
  selected = if cfg.use != null then cfg.use else if lib.length names == 1 then lib.head names else null;
in {
  options.office.transcription = {
    enable = lib.mkEnableOption "transcription";
    providers = mkOption { type = types.attrsOf types.str; default = {}; };
    use = mkOption { type = types.nullOr types.str; default = null; };
  };
  config = lib.mkIf cfg.enable {
    assertions = [
      {
        assertion = names != [];
        message = "office.transcription: enable a provider";
      }
      {
        assertion = lib.length names < 2 || selected != null;
        message = "office.transcription: choose one provider with office.transcription.use";
      }
      {
        assertion = selected == null || cfg.providers ? ${selected};
        message = "office.transcription.use: select an enabled provider";
      }
    ];
    office.manifest.transcription = cfg.providers.${toString selected} or null;
  };
}
