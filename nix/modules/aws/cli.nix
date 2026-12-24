{ pkgs, staged ? null, pin ? null }:
let
  policy = ../../helper/aws;
  stock = pkgs.lib.importJSON (policy + "/binding.json");
  version = if pin == null then stock.version else pin.version;
  url = "https://awscli.amazonaws.com/awscli-exe-linux-x86_64-${version}.zip";
  release = (pkgs.lib.importJSON ../../policy/releases.json).${url};
  locked = pin.systems.x86_64-linux;
  hash = if pin == null then builtins.convertHash { hash = stock.sha256; hashAlgo = "sha256"; toHashFormat = "sri"; }
    else locked.hash;
  sha256 = builtins.convertHash { inherit hash; hashAlgo = "sha256"; toHashFormat = "base16"; };
  published = if pin == null then release.releaseDate else pin.published;
  # A locked release carries its own detached signature.
  signature = if pin == null then policy + "/aws.sig" else "aws.sig";
in
assert pkgs.stdenv.hostPlatform.system == "x86_64-linux";
assert pkgs.lib.versionAtLeast version "2.40.4";
assert if pin == null then
  staged == null && stock.url == url && builtins.hashFile "sha256" signature == stock.signature &&
  release.hash == hash && release.version == version
  else staged != null && locked.url == url;

pkgs.stdenvNoCC.mkDerivation {
  pname = "aws-cli";
  inherit version;
  src = if staged != null then staged else pkgs.fetchurl { inherit url hash; };
  passthru.provenance = {
    source = "upstream-release";
    releaseDate = published;
    inherit version url hash;
  };
  dontUnpack = true;
  dontStrip = true;
  nativeBuildInputs = [ pkgs.autoPatchelfHook pkgs.unzip pkgs.gnupg ] ++ pkgs.lib.optional (staged != null) pkgs.makeWrapper;
  buildInputs = [ pkgs.zlib pkgs.stdenv.cc.cc.lib pkgs.libxcrypt-legacy pkgs.libffi pkgs.openssl ];
  installPhase = ''
    ${pkgs.lib.optionalString (pin != null) "echo ${pkgs.lib.escapeShellArg locked.signature} | base64 -d >aws.sig\n"}bash ${policy}/verify.sh "$src" ${signature} ${policy}/aws.asc ${stock.fingerprint} ${sha256} expired-key
    unzip -q "$src"
    mkdir -p "$out/bin" "$out/libexec"
    mv aws/dist "$out/libexec/aws"
    chmod -R u+w "$out/libexec/aws"
    ${if staged == null then ''ln -s "$out/libexec/aws/aws" "$out/bin/aws"'' else ''
      makeWrapper "$out/libexec/aws/aws" "$out/bin/aws" \
        --suffix PATH : ${pkgs.lib.makeBinPath [ pkgs.mandoc pkgs.less ]}
    ''}
    ln -s "$out/libexec/aws/aws_completer" "$out/bin/aws_completer"
  '';
  doInstallCheck = staged != null;
  installCheckPhase = ''
    export HOME="$TMPDIR" AWS_PAGER="" AWS_EC2_METADATA_DISABLED=true
    "$out/bin/aws" --version | grep -F "aws-cli/$version "
    "$out/bin/aws" help > "$TMPDIR/help"
    test -s "$TMPDIR/help"
  '';
}
