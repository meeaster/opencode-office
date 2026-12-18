args@{ config, lib, pkgs, ... }:
let
  inherit (lib) mkOption types;
  o = config.office;
  inherit (o.policy) sources;
  list = mkOption { type = types.listOf types.nonEmptyStr; default = []; };
  root = if args ? inputs.self then args.inputs.self.outPath else null;
  read = file: fallback: if root != null && builtins.pathExists "${root}/${file}"
    then lib.importJSON "${root}/${file}" else fallback;
  lock = read "flake.lock" { nodes = {}; root = "root"; };
  inputs = lib.mapAttrs (_: node: node.locked or {}) (removeAttrs lock.nodes [ lock.root ]);
  releases = lib.importJSON ../../policy/releases.json;
  gitEvidence = lib.importJSON ../../policy/git.json;
  recipesDir = ../tools/recipes;
  recipes = lib.mapAttrs (id: _: lib.importJSON (recipesDir + "/${id}/recipe.json"))
    (lib.filterAttrs (_: kind: kind == "directory") (if builtins.pathExists recipesDir then builtins.readDir recipesDir else {}));
  locked = id: pin:
    let recipe = if id == null then null else o.tools.${id}.recipe or null;
    in recipe != null && recipes ? ${recipe} &&
      pin == (import ../../lib/locked-tool.nix { inherit pkgs; inherit (o) toolsLock; } recipe).provenance;
  approved = id: pin:
    let
      hash = pin.hash or (pin.sha256 or "");
      url = pin.url or "";
      reviewed = releases.${url} or null;
    in pin ? version && pin.version != "" &&
      ((pin.source or "" == "nixpkgs" && !(pin ? url) && hash == "") ||
        (builtins.match "([0-9a-f]{64}|sha256-[a-zA-Z0-9+/]{43}=|sha512-[a-zA-Z0-9+/]{86}==)" hash != null &&
         builtins.match "[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:]+([.][0-9]+)?Z" (pin.releaseDate or "") != null &&
         !(lib.hasInfix ".." url) && !(lib.hasInfix "%" url) &&
         (if locked id pin then true else if builtins.elem (pin.source or "") [ "npm" "cargo" ] then
            (import ../../policy/coverage.nix { inherit lib; }).admitted url hash
          else pin.source or "" == "upstream-release" && lib.any (p: lib.hasPrefix p url) sources.releases &&
            (reviewed != null && reviewed.url == url && reviewed.hash == hash && reviewed.releaseDate == pin.releaseDate && reviewed.version == pin.version)))) &&
      lib.all (approved null) (pin.dependencies or []);
  gitSource = p:
    if p.type or "" == "github" && !(p ? host) then "github:${p.owner}/${p.repo}"
    else if p.type or "" == "git" && lib.hasPrefix "file:///" (p.url or "") then p.url else "";
in {
  options.office.policy = {
    sources = { flakes = list; releases = list; registries = list; };
    screening = lib.mkEnableOption "installing the cold-cache admission toolchain privately for office policy admit --screen";
  };
  config = {
    office.policy.sources = {
      flakes = [ "github:NixOS/nixpkgs" "github:nix-community/home-manager" "github:meeaster/opencode-office" ];
      releases = lib.importJSON ../../policy/sources.json;
    };
    assertions = lib.mapAttrsToList (id: p: {
      assertion = lib.elem (gitSource p) sources.flakes && builtins.match "[a-f0-9]{40}" (p.rev or "") != null &&
        builtins.match "sha256-[a-zA-Z0-9+/]{43}=" (p.narHash or "") != null &&
        (gitEvidence."${gitSource p}/${p.rev}".narHash or p.narHash) == p.narHash;
      message = "office.policy: unapproved or unlocked flake input ${id}";
    }) inputs ++ lib.mapAttrsToList (id: t: {
      assertion = t.provenance.version == lib.getVersion t.package &&
        (if builtins.elem (t.provenance.source or "") [ "local" "configured" ] then
          (t.provenance.source == "configured" || inputs ? ${id}) &&
          builtins.attrNames t.provenance == [ "source" "version" ]
         else approved id t.provenance);
      message = "office.policy: unapproved source, missing hash or incomplete provenance for ${id}";
    }) o.tools ++ lib.mapAttrsToList (id: pin: {
      assertion = approved null pin;
      message = "office.policy: unapproved or incomplete acquisition ${id}";
    }) (o.manifest.acquisitions or {}) ++ [{
      assertion = lib.all (p: lib.hasPrefix "https://" p && lib.hasSuffix "/" p) sources.releases;
      message = "office.policy.sources.releases: use HTTPS directory prefixes ending in /";
    }];
    office.manifest = {
      inherit releases gitEvidence;
      admissionRecipes = recipes;
      admissionLibrary = "${../../lib}";
      verified = lib.importJSON ../../policy/verified.json;
      lockedInputs = inputs;
      admissionLedger = "${../../policy/ledger.json}";
      imageLedger = (read "nix/policy/ledger.json" {}).images or {};
      admissionBin = lib.mkIf o.policy.screening "${import ../../policy/firewall.nix { inherit pkgs; }}/bin";
      acquisitions.sfw = lib.mkIf o.policy.screening (lib.importJSON ../../policy/sfw.json);
    };
  };
}
