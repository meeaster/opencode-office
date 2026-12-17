{ pkgs, identity, sops, source, prefix, id, name, core ? false, dependencies ? null }:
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
  cp -r ${root}/{packages,sdk,package.json,pnpm-lock.yaml} core/
  cp ${root}/test/plugin-host/package.json core/host.json
  chmod -R u+w core
  cd core
  ${lib.optionalString (core && name == "chatgpt-apps") ''
    substituteInPlace packages/chatgpt-apps/plugin/credential.ts --replace-fail 'execFile("office"' 'execFile("${pkgs.callPackage ../pkgs/office.nix {}}/bin/office"'
  ''}
  ${lib.optionalString (core && lib.elem name [ "github" "design" ]) ''
    # Bind the legacy watcher to generation-owned SOPS and the runtime identity path.
    file=packages/secrets/applied.ts
    sed -i -e '/^import .*@office\/core/d' \
      -e 's|const sops = yield.*|const sops = { success: {status:"ready", path:"${sops}/bin/sops"} };|' \
      -e '/if (Result.isFailure(sops)/,+2d' "$file"
    substituteInPlace "$file" --replace-fail 'encoding: "utf8", maxBuffer' \
      ${lib.escapeShellArg "env: { SOPS_AGE_KEY_FILE: ${builtins.toJSON identity} }, encoding: \"utf8\", maxBuffer"}
  ''}
  ${if core then "" else ''
    mkdir -p extra/node_modules/@office
    cp -r ${source}/. extra/
    ln -s ../../.. extra/node_modules/@office/core
    ${pkgs.lib.optionalString (dependencies != null) ''
      cp -r ${dependencies}/. extra/node_modules/
    ''}
  ''}
  bun --no-install --no-env-file --config=/dev/null ${./.}/bundle.mjs \
    ${if core then "packages/${name}" else "extra"} ${pkgs.lib.escapeShellArgs [ prefix id ]} "$out"
''
