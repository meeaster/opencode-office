{ config, lib, pkgs, ... }:
let
  inherit (lib) mkOption types;
  inherit (config.office) tools toolsLock;
  locked = import ../../lib/locked-tool.nix { inherit pkgs toolsLock; };
  # Keep the module's runtime inside the locked package: a consumer may
  # supply its own exposed launcher that execs package/bin/<name>.
  runtime = id: let
    inherit (config) office;
    upstream = locked id;
    args = { inherit pkgs office upstream; };
  in if id == "baku" && (office.baku.enable or false) then import ../baku/package.nix args
    else if id == "agent-desktop-windows" && (office.agent-desktop.enable or false) then import ../agent-desktop/package.nix args
    else if id == "agent-browser" && (office.browser.enable or false) then (import ../browser/agent.nix args).package
    else upstream;
  recipes = builtins.readDir ../tools/recipes;
  meets = import ../tools/at-least.nix lib;
  # ImageMagick numbers rebuilds of a stable release after the dash.
  meetsFloor = id: version: floor: meets version (
    if id == "imagemagick" && builtins.match "[0-9]+[.][0-9]+[.][0-9]+-[0-9]+" version != null &&
       builtins.match "[0-9]+[.][0-9]+[.][0-9]+" floor != null then "${floor}-0" else floor);
  tool = types.submodule ({ name, config, options, ... }:
    let
      id = if name == "claude" then "claude-code" else name;
      upstream = config.source == "upstream";
      automatic = recipes ? ${id} && !((lib.importJSON (../tools/recipes + "/${id}/recipe.json")).explicit or false);
      # Inspect priority without evaluating the default package, which itself needs source.
      custom = options.package.highestPrio < (lib.mkOptionDefault null).priority;
      suitable = lib.all (meetsFloor name (lib.getVersion config.stock)) (lib.attrValues config.floors);
      withCompanions = pin: pin // lib.optionalAttrs (config.companions != []) {
        dependencies = (pin.dependencies or []) ++ config.companions;
      };
    in {
      options = {
        source = mkOption {
          type = types.enum [ "nixpkgs" "upstream" ];
          default = if automatic && !custom && !suitable then "upstream" else "nixpkgs";
        };
        recipe = mkOption { type = types.nullOr types.str; readOnly = true; default = if upstream then id else null; };
        stock = mkOption {
          type = types.package;
          internal = true;
          default = pkgs.${name} or (throw "office.tools.${name}: set package explicitly");
        };
        package = mkOption {
          type = types.package;
          default = if upstream then runtime id else config.stock;
        };
        # Agent launchers must wrap the selected binary, including custom packages.
        exposed = mkOption { type = types.package; default = config.package; internal = true; };
        executables = mkOption {
          type = types.attrsOf types.str;
          internal = true;
          readOnly = true;
          default = lib.genAttrs config.bins (bin: "${lib.getBin config.exposed}/bin/${bin}");
        };
        companions = mkOption { type = types.listOf (pkgs.formats.json {}).type; default = []; internal = true; };
        lockedProvenance = mkOption {
          type = types.nullOr (pkgs.formats.json {}).type;
          internal = true;
          readOnly = true;
          default = if upstream then withCompanions (locked id).provenance else null;
        };
        floors = mkOption { type = types.attrsOf types.str; default = {}; };
        bins = mkOption { type = types.listOf (types.strMatching "[a-zA-Z0-9_+.-]+"); default = []; };
        minAgeHours = mkOption {
          type = types.nullOr types.ints.unsigned;
          default = null;
          description = "Minimum hours for the tool release and its reviewed source archive; null inherits the office policy.";
        };
        hold = mkOption { type = types.nullOr types.str; default = null; };
        updateExemption = mkOption {
          type = types.nullOr types.nonEmptyStr;
          default = null;
          description = "Reason the owner maintains this package outside scheduled discovery. Does not waive admission.";
        };
        provenance = mkOption {
          type = (pkgs.formats.json {}).type;
          apply = withCompanions;
          default = if upstream then (locked id).provenance else config.package.provenance or {
            source = if custom then "configured" else "nixpkgs";
            version = lib.getVersion config.package;
          };
        };
      };
    });
  verified = id: t: pkgs.symlinkJoin {
    name = "office-tool-${lib.strings.sanitizeDerivationName id}";
    paths = [ (lib.getBin t.exposed) ];
    postBuild = lib.concatMapStrings (bin: ''
      test -f "$out/bin/${bin}" && test -x "$out/bin/${bin}" || {
        echo ${lib.escapeShellArg "office.tools.${id}: no executable ${bin}"} >&2; exit 1
      }
    '') (lib.unique t.bins);
  };
in {
  options.office.toolsLock = mkOption {
    type = types.nullOr types.path;
    default = null;
    description = "Consumer tools.lock.json generated by office update.";
  };
  options.office.tools = mkOption { type = types.attrsOf tool; default = {}; };
  config = {
    assertions = lib.concatLists (lib.mapAttrsToList (id: t:
      let
        version = lib.getVersion t.package;
        expected = runtime t.recipe;
      in [
        {
          assertion = t.recipe == null || (t.package == expected &&
            (t.package.provenance or null) == expected.provenance && t.provenance == t.lockedProvenance);
          message = "office.tools.${id}: upstream requires the locked package and provenance; remove overrides";
        }
        {
          assertion = t.recipe != "terraform" || builtins.elem "terraform" config.office.catalog;
          message = "Select Terraform in office.catalog to accept its Business Source License";
        }
        {
          assertion = t.recipe != "claude-code" || (id == "claude" && config.office.claude.enable &&
            config.office.claude.provision && config.office.claude.acceptLicense);
          message = "provision Claude through office.claude with explicit office.claude.acceptLicense";
        }
        {
          assertion = t.floors != {} && t.bins != [];
          message = "office.tools.${id}: remove the stale override or declare bins and a consumer floor";
        }
        {
          assertion = t.hold == null || t.hold == version;
          message = "office.tools.${id}: select a package matching hold ${toString t.hold} (got ${version})";
        }
      ] ++ lib.mapAttrsToList (who: floor: {
        assertion = meetsFloor id version floor;
        message = "office.tools.${id}: ${who} needs >= ${floor}; got ${version}";
      }) t.floors) tools);
    home.packages = lib.mapAttrsToList verified tools;
    office.manifest.tools = lib.mapAttrs (_: t: {
      inherit (t) floors hold minAgeHours recipe updateExemption provenance;
      source = if t.recipe == null then t.provenance.source else t.source;
      version = lib.getVersion t.package;
      bins = t.executables;
    }) tools;
  };
}
