{ pkgs, lib }:
let
  release = name: version: releaseDate: hash: url: extra:
    assert name != "cdk" || (import ../../policy/coverage.nix { inherit lib; }).admitted url hash;
    pkgs.stdenvNoCC.mkDerivation ({
      pname = name;
      inherit version;
      src = pkgs.fetchurl { inherit url; ${if lib.hasPrefix "sha512-" hash then "hash" else "sha256"} = hash; };
      dontStrip = true;
      dontUnpack = true;
      passthru.provenance = {
        source = if name == "cdk" then "npm" else "upstream-release";
        inherit version url hash releaseDate;
      };
      nativeBuildInputs = [ pkgs.autoPatchelfHook ];
      buildInputs = [ pkgs.stdenv.cc.cc.lib ];
      installPhase = ''
        tar xf "$src" ${name}
        install -Dm755 ${name} "$out/bin/${name}"
      '';
    } // extra);
  aws = name: dir: {
    nativeBuildInputs = [ pkgs.unzip pkgs.autoPatchelfHook ];
    buildInputs = [ pkgs.zlib pkgs.stdenv.cc.cc.lib pkgs.libxcrypt-legacy pkgs.libffi pkgs.openssl ];
    installPhase = ''
      mkdir -p "$out/bin"
      unzip -q "$src"
      cp -r ${dir}/dist "$out/dist"
      chmod -R u+w "$out/dist"
      ln -s "$out/dist/${name}" "$out/bin/${name}"
    '';
  };
  pin = builtins.head (lib.importJSON ../../../packages/atlassian/releases.json);
in {
  aws = release "aws" "2.40.4" "2026-11-16T20:09:44Z"
    "sha256-gfVzwqCs5wz7l6pNAUwXy9YFywTLrQmtvHqvnAl5ro4="
    "https://awscli.amazonaws.com/awscli-exe-linux-x86_64-2.40.4.zip" (aws "aws" "aws");
  sam = release "sam" "1.175.0" "2026-12-10T01:36:05Z"
    "395d589b626b7e499679bf7f388a25bf827478f8de4c476771eb4acaa013b819"
    "https://github.com/aws/aws-sam-cli/releases/download/v1.175.0/aws-sam-cli-linux-x86_64.zip" (aws "sam" ".");
  cdk = release "cdk" "2.1150.0" "2026-12-10T16:05:30.618Z"
    "sha512-As5zs8aeIaBmrX3vFroo1C+oKVAPL0fAmupF9A1uc3oBiRPArQbkdTEEnc6ojcpHx0f7J4U/xKO9nqgV1+l6fQ=="
    "https://registry.npmjs.org/aws-cdk/-/aws-cdk-2.1150.0.tgz" {
      nativeBuildInputs = [ pkgs.makeWrapper ];
      installPhase = ''
        mkdir -p "$out/bin"
        tar xf "$src" -C "$out"
        makeWrapper ${pkgs.nodejs}/bin/node "$out/bin/cdk" --add-flags "$out/package/bin/cdk" --set CDK_DISABLE_VERSION_CHECK 1
      '';
    };
  act = release "act" "0.2.99" "2026-11-28T00:03:44Z"
    "244abf6b011257ae959be907d618a8243863991020190c9107e151b545e32cdd"
    "https://github.com/nektos/act/releases/download/v0.2.99/act_Linux_x86_64.tar.gz" {};
  pup = release "pup" "3.2.1" "2026-12-11T02:01:39Z"
    "c190e23f63b31f7bc6f7f5c3eb194ee9760485670cb603890f0d79a90459c2cf"
    "https://github.com/DataDog/pup/releases/download/v3.2.1/pup_3.2.1_Linux_x86_64.tar.gz" {};
  twg = release "twg" pin.version pin.published pin.sha256.linux-x64
    "https://teamwork-graph.atlassian.com/cli/twg-linux-x64-v${pin.version}" {
      installPhase = ''install -Dm755 "$src" "$out/bin/twg"'';
    };
}