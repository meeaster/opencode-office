args@{ config, lib, options, pkgs, ... }:
let
  inherit (lib) mkOption types;
  o = config.office;
  inherit (o.policy) sources;
  list = mkOption { type = types.listOf types.nonEmptyStr; default = []; };
  root = if args ? inputs.self then args.inputs.self.outPath else null;
  read = file: fallback: if root != null && builtins.pathExists "${root}/${file}"
    then lib.importJSON "${root}/${file}" else fallback;
  lock = read "flake.lock" { nodes = {}; root = "root"; };
  # Mark the nodes office.update.automaticInputs lets follow nixos-unstable.
  automatic = map (name: (lock.nodes.${lock.root}.inputs or {}).${name} or "") o.update.automaticInputs;
  inputs = lib.mapAttrs (id: node: let locked = removeAttrs (node.locked or {}) [ "branch" ]; in locked // lib.optionalAttrs
    (builtins.elem id automatic && node.original.ref or "" == "nixos-unstable" && !(node.original ? rev) &&
      locked.type or "" == "github" && !(locked ? host) && locked.owner or "" == "NixOS" && locked.repo or "" == "nixpkgs")
    { branch = "nixos-unstable"; }) (removeAttrs lock.nodes [ lock.root ]);
  releases = lib.importJSON ../../policy/releases.json;
  defaults = lib.importJSON ../../policy/sources.json;
  # Only these reviewed recipes may supply a primary URL outside the global
  # list. A replacement allowlist (even mkForce of the defaults) takes precedence.
  scoped = [
    "actionlint" "age" "bat" "direnv" "fd" "flux2" "gdu" "gh" "gitleaks" "go"
    "helm" "imagemagick" "jq" "kubeconform" "node" "oxfmt" "pre-commit" "python"
    "ripgrep" "shellcheck" "shfmt" "sops" "terraform" "tflint" "yamllint" "yt-dlp"
    "zizmor" "zstd"
  ];
  useDefaults = options.office.policy.sources.releases.highestPrio == lib.modules.defaultOverridePriority;
  selected = builtins.filter (id: (o.tools.${id}.recipe or null) == id) (scoped ++ [ "wrangler" "aws-cli" ]);
  toolLock = if selected == [] then { version = 1; tools = {}; } else lib.importJSON o.toolsLock;
  inherit (pkgs.stdenv.hostPlatform) system;
  appliedPin = id: let pin = toolLock.tools.${id}; in {
    inherit (pin) version published;
    systems.${system} = { inherit (pin.systems.${system}) url hash; }
      // lib.optionalAttrs (id == "wrangler") { inherit (pin.systems.${system}) packages; }
      // lib.optionalAttrs (id == "aws-cli") { inherit (pin.systems.${system}) signature; };
  };
  globalRelease = url: lib.any (p: lib.hasPrefix p url) sources.releases;
  gitEvidence = lib.importJSON ../../policy/git.json;
  recipesDir = ../tools/recipes;
  recipes = lib.mapAttrs (id: _: lib.importJSON (recipesDir + "/${id}/recipe.json"))
    (lib.filterAttrs (_: kind: kind == "directory") (if builtins.pathExists recipesDir then builtins.readDir recipesDir else {}));
  locked = id: pin:
    let recipe = if id == null then null else o.tools.${id}.recipe or null;
    in recipe != null && recipes ? ${recipe} && pin == o.tools.${id}.lockedProvenance &&
      (pin.source != "upstream-release" || globalRelease pin.url ||
        (useDefaults && recipe == id && lib.elem id scoped && (recipes.${recipe}.explicit or false)));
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
          else pin.source or "" == "upstream-release" && globalRelease url &&
            (reviewed != null && reviewed.url == url && reviewed.hash == hash && reviewed.releaseDate == pin.releaseDate && reviewed.version == pin.version)))) &&
      (locked id pin || lib.all (approved null) (pin.dependencies or []));
  gitSource = p:
    if p.type or "" == "github" && !(p ? host) then "github:${p.owner}/${p.repo}"
    else if p.type or "" == "git" && lib.hasPrefix "file:///" (p.url or "") then p.url else "";
in {
  options.office.policy = {
    sources = { flakes = list; releases = list; registries = list; };
    zeroDayBundles = mkOption {
      type = types.attrsOf (types.listOf types.nonEmptyStr);
      default = {};
      internal = true;
      description = "Exact reviewed binary and matching source URLs for opted-in tools.";
    };
    ownerRepositories = mkOption {
      type = types.listOf (types.strMatching "file:///[A-Za-z0-9_./-]+");
      default = [];
      description = "Local Git repositories you control. Commits reachable from HEAD qualify without an age wait; only the applied controller's list counts.";
    };
    screening = lib.mkEnableOption "installing the cold-cache admission toolchain privately for office policy admit --screen";
  };
  config = {
    office.policy.sources = {
      flakes = [ "github:NixOS/nixpkgs" "github:nix-community/home-manager" "github:meeaster/opencode-office" ] ++ o.policy.ownerRepositories;
      releases = defaults;
    };
    assertions = lib.mapAttrsToList (id: p: {
      assertion = lib.elem (gitSource p) sources.flakes && builtins.match "[a-f0-9]{40}" (p.rev or "") != null &&
        builtins.match "sha256-[a-zA-Z0-9+/]{43}=" (p.narHash or "") != null &&
        (gitEvidence."${gitSource p}/${p.rev}".narHash or p.narHash) == p.narHash;
      message = "office.policy: unapproved or unlocked flake input ${id}";
    }) inputs ++ lib.mapAttrsToList (id: t: {
      assertion = lib.all (approved null) t.companions && t.provenance.version == lib.getVersion t.package &&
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
      admissionRecipeSources = {
        inherit defaults;
        scoped = lib.optionals useDefaults scoped;
        # Keep only the applied pins for policy check. Admission of a first
        # selection validates the candidate lock with the same controller recipes.
        lock = { inherit (toolLock) version; tools = lib.genAttrs selected appliedPin; };
      };
      admissionRecipes = recipes // lib.optionalAttrs (recipes ? cargo-fframes) {
        cargo-fframes = recipes.cargo-fframes // { lock = builtins.readFile ../../policy/cargo-fframes.lock; };
      };
      admissionLibrary = "${../../lib}";
      lockedInputs = inputs;
      admissionLedger = "${../../policy/ledger.json}";
      imageLedger = (read "nix/policy/ledger.json" {}).images or {};
      admissionBin = lib.mkIf o.policy.screening "${import ../../policy/firewall.nix { inherit pkgs; }}/bin";
      acquisitions.sfw = lib.mkIf o.policy.screening (lib.importJSON ../../policy/sfw.json);
    };
  };
}
