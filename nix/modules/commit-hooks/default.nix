{ config, lib, pkgs, ... }:
let
  o = config.office;
  # The clone outlives the generation. Keep its hook pointed at the active
  # launcher, never at a store interpreter subject to collection.
  hook = pkgs.writeText "office-pre-commit" ''
    #!/bin/sh
    exec "$HOME/.local/share/office/pre-commit" "$@"
  '';
  manage = pkgs.writeShellScript "office-hook" ''
    set -eu
    export PATH=${lib.makeBinPath [ pkgs.git pkgs.coreutils ]}
    cd ${lib.escapeShellArg o.dir} || exit 0
    [[ $1 == withdraw || -f .pre-commit-config.yaml ]] || exit 0
    top=$(git rev-parse --show-toplevel 2>/dev/null) || exit 0
    [[ "$(pwd -P)" = "$(realpath "$top")" ]] || exit 0
    if [[ $1 == withdraw ]]; then
      file="$(git rev-parse --git-common-dir)/hooks/pre-commit"
      if [[ -f $file && ! -L $file ]] && ${pkgs.diffutils}/bin/cmp -s ${hook} "$file"; then
        rm -- "$file"
      fi
      exit 0
    fi
    if git config --get core.hooksPath >/dev/null; then
      echo "Office pre-commit: core.hooksPath set; configure your own hook" >&2
      [[ $1 != check ]]
      exit
    fi
    file=$(git rev-parse --git-path hooks/pre-commit)
    if [[ -e $file || -L $file ]]; then
      if [[ -f $file && -x $file ]] && ${pkgs.diffutils}/bin/cmp -s ${hook} "$file"; then exit 0; fi
      echo "Office pre-commit: leaving existing hook $file alone" >&2
      [[ $1 != check ]]
    elif [[ $1 == install ]]; then
      install -Dm755 ${hook} "$file"
    else
      echo "Office pre-commit: missing hook; activate again" >&2
      exit 1
    fi
  '';
in {
  options.office.commit-hooks.enable = lib.mkEnableOption "pre-commit in the workspace clone";
  config = lib.mkMerge [
    {
      # The previous generation knows the original workspace even after a move.
      home.activation.officeWithdrawHook = lib.hm.dag.entryBetween [ "linkGeneration" ] [ "writeBoundary" ] ''
        previous="''${oldGenPath:-}/home-files/.local/share/office/hook-manager"
        if [[ -L $previous && -x $previous && $(${pkgs.coreutils}/bin/readlink -f "$previous") != ${if o.commit-hooks.enable then manage else "disabled"} ]]; then
          run "$previous" withdraw
        fi
      '';
    }
    (lib.mkIf o.commit-hooks.enable {
      home.file.".local/share/office/hook-manager".source = manage;
      office.tools.pre-commit = { bins = [ "pre-commit" ]; floors.commit-hooks = "4.7.0"; };
      home.file.".local/share/office/pre-commit".source = pkgs.writeShellScript "pre-commit" ''
        export PATH=${lib.makeBinPath ([ pkgs.git pkgs.coreutils ] ++
          lib.optional o.secret-scanning.enable o.tools.gitleaks.package)}:$PATH
        exec ${lib.getBin o.tools.pre-commit.package}/bin/pre-commit run --hook-stage pre-commit
      '';
      home.activation.officeCommitHooks = lib.hm.dag.entryAfter [ "linkGeneration" "officeSeeds" ] ''
        run ${manage} install
      '';
      office.checks.commit-hooks = "${manage} check";
    })
  ];
}
