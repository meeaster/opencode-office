{ pkgs }:
let
  inherit (pkgs) lib fetchurl;
  tarball = name: version: releaseDate: hash: {
    source = "npm";
    inherit version releaseDate hash;
    url = "https://registry.npmjs.org/${name}/-/${baseNameOf name}-${version}.tgz";
  };
  fetch = pin: fetchurl { inherit (pin) url hash; };
  # npm's JS entry point loads a platform-specific package at runtime.
  cli = pname: version: main: native: bins:
    let
      pin = tarball pname version main.date main.hash;
      binding = if native == null then null else tarball native.name version native.date native.hash;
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
        mkdir -p "$root/node_modules/${native.name}"
        tar xzf ${fetch binding} -C "$root/node_modules/${native.name}" --strip-components=1
      '' + lib.concatMapStrings (bin: ''
        makeWrapper ${pkgs.nodejs_26}/bin/node "$out/bin/${bin}" --add-flags "$root/bin/${bin}"
      '') bins;
    };
in {
  oxlint = cli "oxlint" "1.97.0" {
    date = "2026-12-07T10:44:47.750Z";
    hash = "sha512-0BSyNQtxjPxmp1e+suEfyKdNtT6b8oaMyeQy1kf1dO4slkJq2JOgdKsLGXBTZRtTtjXKhC6rEkkd731+6u4law==";
  } {
    name = "@oxlint/binding-linux-x64-gnu";
    date = "2026-12-07T10:33:25.208Z";
    hash = "sha512-yVeOyVdjI0ZeV2mdbvm9SacPCN587uUaO+wNOyGiFHddobnalsW3G2RS3k6rf1BAlhiptb4UgEAywkdz9PuY6Q==";
  } [ "oxlint" ];
  tsrs = cli "tsrs" "7.1.0-rc.2" {
    date = "2026-12-08T14:41:01.615Z";
    hash = "sha512-xea0fm1FP6VIwIVacTLczPcgsrcrlG1S9Bj6VFKgY+gM82wLATX611++vpcRcY6VMdLXoyvoLe1ULRJACNUlZg==";
  } {
    name = "@tsrs/linux-x64-gnu";
    date = "2026-12-08T14:32:01.857Z";
    hash = "sha512-JpIMENRX3oBZHIkIvwMPK0usB144LWysI79htwGoMUM6RB6tEQBY+J2STAHP+sIm6Vuh/23vn8uGoNF5H5zH4w==";
  } [ "tsrs-lint" "tsrs" ];
  aws-cdk = cli "aws-cdk" "2.1150.0" {
    date = "2026-12-10T16:05:30.618Z";
    hash = "sha512-As5zs8aeIaBmrX3vFroo1C+oKVAPL0fAmupF9A1uc3oBiRPArQbkdTEEnc6ojcpHx0f7J4U/xKO9nqgV1+l6fQ==";
  } null [ "cdk" ];
}
