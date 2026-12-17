{ config, lib, pkgs, ... }:
let
  o = config.office;
  inherit (o.workspace) repos references hooks;
  helper = pkgs.callPackage ../../pkgs/office.nix {};
  active = repos != {} || references != {} || hooks.enable || o.workspace.checkWorktrees;
  hook = pkgs.writeShellScript "office-${o.name}-pre-commit" ''
    export PATH=${lib.makeBinPath ([ pkgs.git pkgs.coreutils ] ++ map (t: t.package) (lib.attrValues o.tools))}:"$PATH"
    exec ${lib.getBin o.tools.pre-commit.package}/bin/pre-commit run --hook-stage pre-commit
  '';
  checkEntries = kind: pattern: lib.mapAttrsToList (name: r: {
    assertion = builtins.match pattern name != null && (r.url != null || r.ref == null) &&
      (r.url == null || (builtins.match ".*[[:cntrl:]].*" r.url == null &&
        builtins.match ".*://[^/]*@.*" r.url == null && !(lib.hasInfix "?" r.url) && !(lib.hasInfix "#" r.url) &&
        !(lib.hasPrefix "-" r.url) && !(lib.hasInfix "::" r.url)));
    message = "office.workspace.${kind}.${name}: use a single valid checkout name and a public URL without credentials (required with ref)";
  });
in {
  options.office.workspace = {
    repos = import ./entries.nix { inherit lib; };
    hooks.enable = lib.mkEnableOption "generation-bound pre-commit hook installation in the workspace Git root";
    checkWorktrees = lib.mkEnableOption "leftover worktree checks even without a repository inventory";
  };
  config = lib.mkMerge [
    (lib.mkIf (repos != {}) {
      office.agent.instructions.repos = lib.concatStringsSep "\n" (
        [ "# Working repositories (office workspace sync clones or fetches; follow checkout instructions)" ] ++
        lib.mapAttrsToList (name: r: "- `repos/${name}/`: ${r.description}${lib.optionalString (r.url == null) " (local only)"}") repos);
    })
    (lib.mkIf active {
      assertions = checkEntries "repos" "[A-Za-z0-9][A-Za-z0-9._-]*" repos ++
        checkEntries "references" "[a-z0-9][a-z0-9-]*" references ++ [{
          assertion = !hooks.enable || !(o.commit-hooks.enable or false);
          message = "Choose one pre-commit hook installer: office.workspace.hooks or office.commit-hooks.";
        }];
      office.manifest.workspace = {
        inherit repos references;
        git = "${pkgs.git}/bin/git";
        checkWorktrees = repos != {} || o.workspace.checkWorktrees;
        hook = if hooks.enable then "${hook}" else null;
      };
      office.checks.workspace = "exec ${helper}/bin/office workspace check";
    })
    (lib.mkIf hooks.enable {
      office.tools.pre-commit = { bins = [ "pre-commit" ]; floors.workspace = "4.7.0"; };
    })
    {
      home.activation.officeHooks = lib.hm.dag.entryAfter [ "officeSeeds" ] ''
        if [[ ${if hooks.enable then "1" else "0"} == 1 || -f ${lib.escapeShellArg "${o.stateDir}/workspace-hook.json"} ]]; then
          run env OFFICE_MANIFEST=${o.manifestFile} ${helper}/bin/office workspace hooks
        fi
      '';
    }
  ];
}
