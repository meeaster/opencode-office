{ config, lib, pkgs, ... }:
let
  o = config.office;
  cfg = o.artifact-share;
  pkg = ../../../packages/artifact-share;
  renderer = pkgs.runCommand "artifact-share" {} ''
    mkdir "$out"
    cp -r ${pkg}/scripts "$out/"
    chmod -R u+w "$out/scripts"
    # The prepared copy must run in CI without Office or Nix.
    substituteInPlace "$out/scripts/build-site.ts" \
      --replace-fail 'office = officeRootOf(packageDir);' \
        'office = prepared ? dirname(dirname(packageDir)) : process.env.OFFICE_ROOT!;'
    sed -i '/^  const read = spawnSync("office",/,/^  return decodeSettings(read.stdout,/c\
      const path = join(office, ".office/runtime/settings.json");\
      return decodeSettings(JSON.stringify(JSON.parse(readFileSync(path, "utf8")).packages["artifact-share"]), path, true);' "$out/scripts/build-site.ts"
  '';
in {
  options.office.artifact-share = {
    enable = lib.mkEnableOption "artifact sharing";
    url = lib.mkOption { type = lib.types.nonEmptyStr; };
    title = lib.mkOption { type = lib.types.str; default = "Artifacts"; };
    theme = lib.mkOption { type = lib.types.str; default = "paper"; };
  };
  config = lib.mkIf cfg.enable {
    office.opencode.bundles.artifact-share = {
      settings = { inherit (cfg) url title theme; };
      source = pkgs.runCommand "artifact-share-assets" {} ''
        mkdir "$out"
        cp -r ${pkg}/skills "$out/"
        chmod -R u+w "$out/skills"
        substituteInPlace "$out/skills/share-artifact/SKILL.md" \
          --replace-fail 'office settings get artifact-share' 'office-artifacts --settings'
      '';
      assets = [ "skills" ];
    };
    office.seeds.artifacts.source = pkgs.runCommand "artifact-share-seed" {} ''
      cp -r ${pkg}/seed/artifacts "$out"
      chmod -R u+w "$out"
      substituteInPlace "$out/README.md" \
        --replace-fail 'bun --no-install .office/packages/artifact-share/scripts/build-site.ts' 'office-artifacts' \
        --replace-fail 'office sync' 'home-manager switch' \
        --replace-fail 'ArtifactShare' 'office.artifact-share' \
        --replace-fail 'office.ts' 'office.nix'
    '';
    office.seeds.".github/workflows/publish-artifacts.yml".source = pkg + "/seed/.github/workflows/publish-artifacts.yml";
    home.packages = [ (pkgs.writeShellScriptBin "office-artifacts" ''
      set -eu
      export OFFICE_ROOT=${lib.escapeShellArg o.dir}
      if [[ ''${1:-} == --settings ]]; then
        exec ${pkgs.jq}/bin/jq -e '.packages["artifact-share"] | {url,title,theme}' "$OFFICE_ROOT/.office/runtime/settings.json"
      fi
      exec ${pkgs.bun}/bin/bun --no-install --no-env-file --config=/dev/null ${renderer}/scripts/build-site.ts "$@"
    '') ];
  };
}
