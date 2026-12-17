{ pkgs }:
let
  inherit (pkgs) lib fetchurl;
  inherit (import ../../policy/coverage.nix { inherit lib; }) npmPin;
  fetch = pin: fetchurl { inherit (pin) url hash; };
  # npm's JS entry point loads a platform-specific package at runtime.
  cli = pname: native: bins:
    let
      pin = npmPin pname;
      inherit (pin) version;
      binding = npmPin native;
    in pkgs.stdenvNoCC.mkDerivation {
      inherit pname version;
      passthru.provenance = pin // { dependencies = lib.optional (native != null) binding; };
      dontUnpack = true;
      nativeBuildInputs = [ pkgs.autoPatchelfHook pkgs.makeWrapper ];
      buildInputs = [ pkgs.stdenv.cc.cc.lib ];
      dontStrip = true;
      installPhase = ''
        root=$out/lib/${pname}
        mkdir -p "$root" "$out/bin"
        tar xzf ${fetch pin} -C "$root" --strip-components=1
      '' + lib.optionalString (native != null) ''
        mkdir -p "$root/node_modules/${native}"
        tar xzf ${fetch binding} -C "$root/node_modules/${native}" --strip-components=1
      '' + lib.concatMapStrings (bin: ''
        makeWrapper ${pkgs.nodejs_26}/bin/node "$out/bin/${bin}" --add-flags "$root/bin/${bin}"
      '') bins;
    };
in {
  oxlint = cli "oxlint" "@oxlint/binding-linux-x64-gnu" [ "oxlint" ];
  tsrs = cli "tsrs" "@tsrs/linux-x64-gnu" [ "tsrs-lint" "tsrs" ];
  aws-cdk = cli "aws-cdk" null [ "cdk" ];
}
