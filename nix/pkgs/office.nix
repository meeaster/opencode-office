{ writeShellScriptBin, bun, runCommand, gnupg }:
let
  runtime = runCommand "office-helper" {} ''
    mkdir -p "$out/policy"
    cp -R ${../helper} "$out/helper"
    cp ${../policy/amd.json} "$out/policy/amd.json"
    ln -s ${gnupg} "$out/gnupg"
  '';
in
writeShellScriptBin "office" ''
  unset BUN_OPTIONS NODE_OPTIONS NODE_PATH
  exec ${bun}/bin/bun --no-install --no-env-file --config=/dev/null ${runtime}/helper/main.ts "$@"
''
