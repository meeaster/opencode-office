{ pkgs, ... }:
let
  releases = import ../tools/releases.nix { inherit pkgs; };
  npm = import ../tools/npm.nix { inherit pkgs; };
in {
  aws = releases.aws-cli;
  sam = releases.aws-sam-cli;
  cdk = npm.aws-cdk;
  act = releases.act;
  pup = releases.pup;
}
