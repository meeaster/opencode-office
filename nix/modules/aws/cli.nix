{ pkgs }:
let
  policy = ../../helper/aws;
  pin = builtins.fromJSON (builtins.readFile (policy + "/binding.json"));
  inherit (pin) version url;
  hash = builtins.convertHash { hash = pin.sha256; hashAlgo = "sha256"; toHashFormat = "sri"; };
in
assert pkgs.stdenv.hostPlatform.system == "x86_64-linux";
assert pkgs.lib.versionAtLeast version "2.40.4";
assert url == "https://awscli.amazonaws.com/awscli-exe-linux-x86_64-${version}.zip";
assert builtins.hashFile "sha256" (policy + "/aws.sig") == pin.signature;
pkgs.stdenvNoCC.mkDerivation {
  pname = "aws-cli";
  inherit version;
  src = pkgs.fetchurl { inherit url hash; };
  passthru.provenance = {
    source = "upstream-release";
    releaseDate = "2026-11-16T20:09:44Z";
    inherit version url hash;
  };
  dontUnpack = true;
  dontStrip = true;
  nativeBuildInputs = [ pkgs.autoPatchelfHook pkgs.unzip pkgs.gnupg ];
  buildInputs = [ pkgs.zlib pkgs.stdenv.cc.cc.lib pkgs.libxcrypt-legacy pkgs.libffi pkgs.openssl ];
  installPhase = ''
    bash ${policy}/verify.sh "$src" ${policy}/aws.sig ${policy}/aws.asc ${pin.fingerprint} ${pin.sha256}
    unzip -q "$src"
    mkdir -p "$out/bin" "$out/libexec"
    mv aws/dist "$out/libexec/aws"
    chmod -R u+w "$out/libexec/aws"
    ln -s "$out/libexec/aws/aws" "$out/bin/aws"
    ln -s "$out/libexec/aws/aws_completer" "$out/bin/aws_completer"
  '';
}
