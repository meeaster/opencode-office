{ pkgs, patch, source, prefix, id, name, core ? false, dependencies ? null }:
let
  # Resolve @office/core via its actual exports, including relative imports
  # outside plugin/. Never take node_modules from the build machine.
  root = ../..;
  inherit (pkgs) lib;
in pkgs.runCommand "office-plugin-${name}" {
  nativeBuildInputs = [ pkgs.bun ];
} ''
  export HOME="$TMPDIR/home"
  mkdir -p "$HOME" core
  cp -r ${root}/{sdk,package.json,pnpm-lock.yaml} core/
  cp ${root}/test/plugin-host/package.json core/host.json
  ${if core then ''
    mkdir -p core/packages
    cp -r ${root}/packages/${name} core/packages/${name}
  '' else ""}
  chmod -R u+w core
  cd core
  ${if core then "" else ''
    mkdir -p extra/node_modules/@office
    cp -r ${source}/. extra/
    ln -s ../../.. extra/node_modules/@office/core
    ${pkgs.lib.optionalString (dependencies != null) ''
      cp -r ${dependencies}/. extra/node_modules/
    ''}
  ''}
  ${patch}
  bun --no-install --no-env-file --config=/dev/null ${./.}/bundle.mjs \
    ${if core then "packages/${name}" else "extra"} ${pkgs.lib.escapeShellArgs [ prefix id ]} "$out"
''
