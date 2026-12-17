{ pkgs }:
let
  inherit (pkgs) lib;
  release = pname: version: releaseDate: hash: url: installPhase:
    pkgs.stdenvNoCC.mkDerivation {
      inherit pname version installPhase;
      src = pkgs.fetchurl { inherit url; sha256 = hash; };
      passthru.provenance = { source = "upstream-release"; inherit version releaseDate hash url; };
      dontUnpack = true;
      dontStrip = true;
      nativeBuildInputs = [ pkgs.autoPatchelfHook pkgs.unzip ];
      buildInputs = [ pkgs.stdenv.cc.cc.lib pkgs.zlib pkgs.libxcrypt-legacy ];
    };
  github = repo: pname: version: date: hash: asset:
    release pname version date hash "https://github.com/${repo}/releases/download/v${version}/${asset}"
      (if lib.hasSuffix ".tar.gz" asset then ''
        tar xzf "$src"
        install -Dm755 "$(find . -type f -name ${pname} -print -quit)" "$out/bin/${pname}"
      '' else ''install -Dm755 "$src" "$out/bin/${pname}"'');
  twg = builtins.head (builtins.fromJSON (builtins.readFile ../../../packages/atlassian/releases.json));
in {
  xurl = github "xdevplatform/xurl" "xurl" "1.3.4" "2026-09-29T21:26:08Z"
    "930b93e49d46664b8720fbdab3d16705641ba8c0c232b2f72b739ce635f57e43" "xurl_Linux_x86_64.tar.gz";
  cargo-xwin = github "rust-cross/cargo-xwin" "cargo-xwin" "0.24.2" "2026-11-26T12:01:36Z"
    "b17075336a26dbbb11e6ad02c91b198da175f2fab7e252ca60cce532ab61337d" "cargo-xwin-v0.24.2.x86_64-unknown-linux-musl.tar.gz";
  pup = github "DataDog/pup" "pup" "3.2.1" "2026-12-11T02:01:39Z"
    "c190e23f63b31f7bc6f7f5c3eb194ee9760485670cb603890f0d79a90459c2cf" "pup_3.2.1_Linux_x86_64.tar.gz";
  act = github "nektos/act" "act" "0.2.99" "2026-11-28T00:03:44Z"
    "244abf6b011257ae959be907d618a8243863991020190c9107e151b545e32cdd" "act_Linux_x86_64.tar.gz";
  agent-browser = github "vercel-labs/agent-browser" "agent-browser" "0.43.0" "2026-11-12T23:09:31Z"
    "10b3b1d5fa8f53f7bc44273bcefaa64299ab77071bc83e75d96de5ed66025c89" "agent-browser-linux-musl-x64";
  twg = release "twg" twg.version twg.published twg.sha256.linux-x64
    "https://teamwork-graph.atlassian.com/cli/twg-linux-x64-v${twg.version}"
    ''install -Dm755 "$src" "$out/bin/twg"'';
  aws-cli = release "aws-cli" "2.40.4" "2026-11-16T20:09:44Z"
    "sha256-gfVzwqCs5wz7l6pNAUwXy9YFywTLrQmtvHqvnAl5ro4="
    "https://awscli.amazonaws.com/awscli-exe-linux-x86_64-2.40.4.zip" ''
      unzip -q "$src"
      mkdir -p "$out/bin" "$out/libexec"
      mv aws/dist "$out/libexec/aws"
      ln -s "$out/libexec/aws/aws" "$out/bin/aws"
      ln -s "$out/libexec/aws/aws_completer" "$out/bin/aws_completer"
    '';
  aws-sam-cli = release "aws-sam-cli" "1.175.0" "2026-12-10T01:36:05Z"
    "395d589b626b7e499679bf7f388a25bf827478f8de4c476771eb4acaa013b819"
    "https://github.com/aws/aws-sam-cli/releases/download/v1.175.0/aws-sam-cli-linux-x86_64.zip" ''
      unzip -q "$src"
      mkdir -p "$out/bin" "$out/libexec"
      mv dist "$out/libexec/sam"
      ln -s "$out/libexec/sam/sam" "$out/bin/sam"
    '';
}
