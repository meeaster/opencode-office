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
        makeWrapper ${pkgs.nodejs_26}/bin/node "$out/bin/${bin}" --add-flags "$root/bin/${bin}"${lib.optionalString (pname == "aws-cdk") " --set CDK_DISABLE_VERSION_CHECK 1"}
      '') bins;
    };
in {
  twg = let
    pin = npmPin "@atlassian/twg-cli-linux-x64";
    publisher = lib.findFirst (p: p.version == pin.version)
      (throw "Missing TWG publisher checksum for ${pin.version}")
      (lib.importJSON ../../../packages/atlassian/releases.json);
  in pkgs.stdenvNoCC.mkDerivation {
    pname = "twg";
    inherit (pin) version;
    passthru.provenance = pin;
    src = fetch pin;
    dontUnpack = true;
    dontStrip = true;
    nativeBuildInputs = [ pkgs.autoPatchelfHook ];
    buildInputs = [ pkgs.stdenv.cc.cc.lib ];
    installPhase = ''
      tar xzf "$src" package/bin/twg
      echo "${publisher.sha256.linux-x64}  package/bin/twg" | sha256sum --check
      install -Dm755 package/bin/twg "$out/bin/twg"
    '';
  };
  oxlint = cli "oxlint" "@oxlint/binding-linux-x64-gnu" [ "oxlint" ];
  tsrs = cli "tsrs" "@tsrs/linux-x64-gnu" [ "tsrs-lint" "tsrs" ];
  aws-cdk = cli "aws-cdk" null [ "cdk" ];
}
