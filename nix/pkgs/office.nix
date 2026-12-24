{ writeShellScript, gh, bun, runCommand, gnupg, lib, exposeGh ? true }:
let
  runtime = runCommand "office-helper" {} ''
    mkdir -p "$out/policy"
    cp -R ${../helper} "$out/helper"
    cp ${../policy/releases.json} "$out/policy/releases.json"
    cp ${../policy/amd.json} "$out/policy/amd.json"
    ln -s ${gnupg} "$out/gnupg"
  '';
  wrapper = name: entry: writeShellScript name ''
    unset BUN_OPTIONS NODE_OPTIONS NODE_PATH
    export PATH="${gh}/bin:$PATH"
    exec ${bun}/bin/bun --no-install --no-env-file --config=/dev/null ${runtime}/helper/${entry} "$@"
  '';
  commands = [ "run-job" "seeds" "repos" "references" "apps" "compose" "secrets" "windows" ];
in
runCommand "office" {} ''
  mkdir -p "$out/bin" "$out/libexec"
  ln -s ${wrapper "office" "main.ts"} "$out/bin/office"
  ${lib.optionalString exposeGh ''ln -s ${gh}/bin/gh "$out/bin/gh"''}
  ${lib.concatMapStringsSep "\n" (name: ''
    ln -s ${wrapper "office-${name}" "entry.ts ${name}"} "$out/libexec/office-${name}"
  '') commands}
''
