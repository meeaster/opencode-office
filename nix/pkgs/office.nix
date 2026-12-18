{ writeShellScript, gh, bun, runCommand, gnupg }:
let
  runtime = runCommand "office-helper" {} ''
    mkdir -p "$out/policy"
    cp -R ${../helper} "$out/helper"
    cp ${../policy/amd.json} "$out/policy/amd.json"
    ln -s ${gnupg} "$out/gnupg"
  '';
  office = writeShellScript "office" ''
    unset BUN_OPTIONS NODE_OPTIONS NODE_PATH
    export PATH="${gh}/bin:$PATH"
    exec ${bun}/bin/bun --no-install --no-env-file --config=/dev/null ${runtime}/helper/main.ts "$@"
  '';
in
runCommand "office" {} ''
  mkdir -p "$out/bin"
  ln -s ${office} "$out/bin/office"
  ln -s ${gh}/bin/gh "$out/bin/gh"
''
