{ config, pkgs, lib, ... }:
let
  npm = import ../tools/npm.nix { inherit pkgs; };
  # cpSync preserves immutable store directory modes, breaking rmSync in finally.
  skill = pkgs.runCommand "typescript-lint" {} ''
    cp -r ${../../../packages/typescript-lint/skills/typescript-lint} "$out"
    chmod -R u+w "$out"
    substituteInPlace "$out/SKILL.md" \
      --replace-fail 'node <skill-directory>/scripts/typescript-lint.mjs' 'typescript-lint'
    substituteInPlace "$out/scripts/typescript-lint.mjs" \
      --replace-fail 'const statuses = [];' \
      'spawnSync("${pkgs.coreutils}/bin/chmod", ["-R", "u+w", tempDir]); const statuses = [];'
  '';
  tools = config.office.tools;
in {
  options.office.typescript-lint.enable = lib.mkEnableOption "read-only TypeScript lint";
  config = lib.mkIf config.office.typescript-lint.enable {
    office.tools = {
      oxlint = { package = lib.mkDefault npm.oxlint; bins = [ "oxlint" ]; floors.typescript-lint = "1.95.0"; };
      tsrs = { package = lib.mkDefault npm.tsrs; bins = [ "tsrs-lint" ]; floors.typescript-lint = "7.1.0-beta"; };
    };
    office.agent.skills.typescript-lint.source = skill;
    home.packages = [ (pkgs.writeShellScriptBin "typescript-lint" ''
      export PATH=${lib.makeBinPath [ tools.oxlint.package tools.tsrs.package pkgs.nodejs_26 pkgs.git ]}:$PATH
      exec ${pkgs.nodejs_26}/bin/node ${skill}/scripts/typescript-lint.mjs "$@"
    '') ];
  };
}
