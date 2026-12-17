{ pkgs }:
let
  inherit (pkgs) lib;
  # Don't merge the private node_modules trees into a single profile.
  cli = name: (pkgs.writeShellScriptBin name ''
    exec ${pkgs.${name}}/bin/${name} "$@"
  '') // { inherit (pkgs.${name}) version; };
  packages = pkgs // (import ./npm.nix { inherit pkgs; }) // (import ./locked.nix { inherit pkgs; })
    // (import ./releases.nix { inherit pkgs; }) // (import ./cargo.nix { inherit pkgs; }) // {
      node = pkgs.nodejs_26;
      shadcn = cli "shadcn";
      wrangler = cli "wrangler";
      python = pkgs.python315;
      rust = pkgs.callPackage ../../pkgs/rust-windows.nix {};
      helm = pkgs.kubernetes-helm;
      flux2 = pkgs.fluxcd;
      # Only selecting Terraform opts into its Business Source License.
      terraform = (import pkgs.path {
        inherit (pkgs.stdenv.hostPlatform) system;
        config.allowUnfreePredicate = p: lib.getName p == "terraform";
      }).terraform;
      # Two Zig versions cannot own the same profile bin.
      zig-0_15 = (pkgs.writeShellScriptBin "zig-0.15" ''exec ${pkgs.zig_0_15}/bin/zig "$@"'')
        // { version = pkgs.zig_0_15.version; };
    };
  bins = {
    node = [ "node" "npm" ];
    python = [ "python3" ];
    rust = [ "rustc" "cargo" "rustfmt" "cargo-clippy" ];
    ripgrep = [ "rg" ];
    sqlite = [ "sqlite3" ];
    zig-0_15 = [ "zig-0.15" ];
    flux2 = [ "flux" ];
    imagemagick = [ "magick" ];
    ffmpeg = [ "ffmpeg" "ffprobe" ];
    terminal-control = [ "termctrl" ];
    age = [ "age" "age-keygen" ];
    tsrs = [ "tsrs-lint" ];
    aws-cli = [ "aws" ];
    aws-sam-cli = [ "sam" ];
    aws-cdk = [ "cdk" ];
  };
  floors = {
    sops = "3.13.3"; age = "1.3.2"; gh = "2.104.0"; bun = "1.4.4";
    bat = "0.26.1"; oxlint = "1.95.0"; tsrs = "7.1.0-beta"; actionlint = "1.7.12";
    shellcheck = "0.11.0"; zizmor = "1.33.1"; act = "0.2.99"; aws-cli = "2.40.4";
    aws-sam-cli = "1.175.0"; aws-cdk = "2.1150.0"; agent-browser = "0.43.0";
    gitleaks = "8.30.1"; pup = "3.2.1"; cargo-xwin = "0.24.2"; zstd = "1.5.5";
    cargo-fframes = "1.4.4"; pre-commit = "4.7.0"; twg = "1.5.0";
  };
in lib.genAttrs (lib.attrNames floors ++ [
  "node" "pnpm" "python" "uv" "go" "rust" "ripgrep" "jq" "fd" "sqlite" "usage" "yt-dlp" "gdu"
  "zig" "zig-0_15" "terraform" "terragrunt" "kind" "kubeconform" "helm" "flux2" "k9s" "shfmt"
  "oxfmt" "tflint" "yamllint" "ghui" "glow" "imagemagick" "ffmpeg" "git-filter-repo" "wrangler"
  "shadcn" "opencode-drive" "openwiki" "xurl" "terminal-control"
]) (name: {
  package = packages.${name};
  bins = bins.${name} or [ name ];
  minimum = floors.${name} or "0";
})
