{ jq, writeShellScriptBin }:
(writeShellScriptBin "jq" ''
  exec ${jq}/bin/jq --monochrome-output "$@"
'') // { inherit (jq) version; }
