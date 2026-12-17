{ pkgs, lib }:
let
  pins = map (line: let
    fields = builtins.match "([a-f0-9]+)  (.+)" line;
    sha256 = builtins.elemAt fields 0;
    url = builtins.elemAt fields 1;
    bridge = lib.hasInfix "librocdxg" url;
  in {
    source = "upstream-release";
    inherit url sha256;
    version = if bridge then "1.2.2" else "7.2.4";
    releaseDate = if bridge then "2026-08-05T07:56:48Z" else "2026-05-26T01:25:03Z";
  }) (lib.splitString "\n" (lib.removeSuffix "\n" (builtins.readFile ../../../packages/baku/scripts/hip.sha256)));
in pkgs.runCommand "baku-rocm-7.2.4-dxg-1.2.2" {
  passthru.provenance = pins;
} (lib.concatMapStrings (pin: ''
  ${pkgs.dpkg}/bin/dpkg-deb -x ${pkgs.fetchurl { inherit (pin) url sha256; }} "$out"
'') pins)
