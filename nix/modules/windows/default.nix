{ config, lib, pkgs, ... }:
let
  inherit (lib) mkOption types;
  o = config.office;
  cfg = o.windows;
  helper = pkgs.callPackage ../../pkgs/office.nix {};
  program = "${helper}/libexec/office-windows";
  override = mkOption {
    type = types.nullOr (types.addCheck (types.strMatching "/.+") (s:
      !builtins.hasContext s && !lib.hasPrefix "/nix/store/" s &&
      lib.all (p: !lib.elem p [ "" "." ".." ]) (lib.tail (lib.splitString "/" s))));
    default = null;
  };
  safePart = p: builtins.match "[a-zA-Z0-9._ -]+" p != null &&
    !lib.hasSuffix "." p && !lib.hasSuffix " " p &&
    builtins.match "(con|prn|aux|nul|com[0-9]|lpt[0-9])([.].*)?" (lib.toLower p) == null;
  install = types.submodule ({ config, ... }: {
    options = {
      kind = mkOption { type = types.enum [ "sync" "executable" "installer" ]; };
      source = mkOption {
        type = if config.kind == "installer" then types.enum [ "https://github.com/anomalyco/opencode/releases/download" ]
          else types.addCheck types.path (p: builtins.isPath p || builtins.hasContext "${p}");
      };
      target.root = mkOption { type = types.enum [ "roaming" "local" ]; };
      target.path = mkOption { type = types.addCheck types.str (s: lib.all safePart (lib.splitString "/" s)); };
      version = mkOption { type = types.nullOr types.nonEmptyStr; default = null; };
      adapter = mkOption { type = types.nullOr (types.enum [ "rune" "opencode" ]); default = null; };
    };
  });
  targets = lib.mapAttrsToList (_: i: "${i.target.root}/${lib.toLower i.target.path}") cfg.installs;
in {
  options.office.windows = {
    enable = lib.mkEnableOption "Windows profile delivery from WSL";
    appData = override;
    localAppData = override;
    installs = mkOption { type = types.attrsOf install; default = {}; };
  };
  config = lib.mkMerge [
    {
      assertions = [
        { assertion = cfg.enable || cfg.installs == {};
          message = "office.windows.installs requires office.windows.enable = true"; }
        { assertion = lib.all (a: lib.count (b: lib.hasPrefix "${a}/" "${b}/") targets == 1) targets;
          message = "office.windows.installs: use distinct non-overlapping Windows targets"; }
      ] ++ lib.mapAttrsToList (name: i: {
        assertion = if i.kind == "sync" then i.version == null && lib.elem i.adapter [ null "rune" ]
          else i.version != null && (if i.kind == "executable" then
            i.adapter == null && lib.hasSuffix ".exe" (lib.toLower i.target.path)
          else i.adapter == "opencode" && i.target == { root = "local"; path = "Programs/OpenCode"; });
        message = "office.windows.installs.${name}: invalid version, target or adapter for ${i.kind}";
      }) cfg.installs;
    }
    (lib.mkIf cfg.enable {
      office.lifecycle.windows = program;
      office.manifest.windows = {
        inherit (cfg) appData localAppData;
        installs = lib.mapAttrs (_: i: i // { source = "${i.source}"; }) cfg.installs;
      };
      home.activation.officeWindows = lib.hm.dag.entryBetween [ "linkGeneration" ] [ "officeClaim" ] ''
        run env OFFICE_MANIFEST=${o.manifestFile} ${program} sync ${lib.escapeShellArg "${config.home.homeDirectory}/.local/share/office/current.json"}
      '';
    })
  ];
}
