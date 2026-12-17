{ writeShellScriptBin, bun }:
writeShellScriptBin "office" ''
  unset BUN_OPTIONS NODE_OPTIONS NODE_PATH
  exec ${bun}/bin/bun --no-install --no-env-file --config=/dev/null ${../helper}/main.ts "$@"
''
