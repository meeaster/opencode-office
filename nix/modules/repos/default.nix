{ config, lib, pkgs, ... }:
let
  o = config.office;
  inherit (o.workspace) repos references;
  hooks = o.commit-hooks;
  helper = pkgs.callPackage ../../pkgs/office.nix {};
  active = repos != {} || references != {} || hooks.enable || o.workspace.checkWorktrees;
  hook = pkgs.writeShellScript "office-${o.name}-pre-commit" ''
    export PATH=${lib.makeBinPath ([ pkgs.git pkgs.coreutils ] ++ map (t: t.exposed) (lib.attrValues o.tools))}:"$PATH"
    set -eu
    config=$(mktemp .office-pre-commit.XXXXXXXX)
    trap 'rm -f "$config"' EXIT
    ${pkgs.python3.withPackages (p: [ p.pyyaml ])}/bin/python -I ${./hook-config.py} >"$config"
    ${o.tools.pre-commit.executables.pre-commit} run --config "$config" --hook-stage pre-commit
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
    checkWorktrees = lib.mkEnableOption "leftover worktree checks even without a repository inventory";
  };
  config = lib.mkMerge [
    (lib.mkIf (repos != {} || references != {}) {
      office.agent.instructions.checkouts = "For repository source and files, prefer the listed local checkout when it contains the requested revision. Check the branch or commit first when version matters; use GitHub for issues, PRs, releases, current upstream state, or a revision not available locally.";
    })
    (lib.mkIf (repos != {}) {
      office.agent.instructions.repos = lib.concatStringsSep "\n" (
        [ "# Working repositories (office repos sync clones or fetches; follow checkout instructions)" ] ++
        lib.mapAttrsToList (name: r: "- `repos/${name}/`: ${r.description} (${if r.url == null then "local only" else r.url})") repos);
    })
    (lib.mkIf active {
      assertions = checkEntries "repos" "[A-Za-z0-9][A-Za-z0-9._-]*" repos ++
        checkEntries "references" "[a-z0-9][a-z0-9-]*" references;
      office.cli.commands.repos = lib.mkIf (repos != {} || references != {} || hooks.enable || o.workspace.checkWorktrees) {
        description = "Sync and check repositories and references";
        executable = "${helper}/libexec/office-repos";
      };
      office.manifest.workspace = {
        inherit repos references;
        git = "${pkgs.git}/bin/git";
        checkWorktrees = repos != {} || o.workspace.checkWorktrees;
        hook = if hooks.enable then "${hook}" else null;
      };
      office.checks.workspace = "exec ${helper}/libexec/office-repos check";
    })
    {
      home.activation.officeHooks = lib.hm.dag.entryAfter [ "officeSeeds" ] ''
        if [[ ${if hooks.enable then "1" else "0"} == 1 || -f ${lib.escapeShellArg "${o.stateDir}/workspace-hook.json"} ]]; then
          run env OFFICE_MANIFEST=${o.manifestFile} ${helper}/libexec/office-repos hooks
        fi
      '';
    }
  ];
}
