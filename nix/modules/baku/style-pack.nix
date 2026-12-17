{ pkgs }:
let
  rev = "6f66abc372071d192bc8875b97ec1c2caf73a1df";
  url = "https://codeload.github.com/anomalyco/baku/tar.gz/${rev}";
  pin = (pkgs.lib.importJSON ../../policy/releases.json).${url};
in pkgs.runCommand "baku-style-pack-${rev}" {
  passthru.provenance = pin;
} ''
  mkdir -p "$out"
  tar xzf ${pkgs.fetchurl { inherit url; sha256 = pin.hash; }} --strip-components=4 \
    -C "$out" baku-${rev}/.opencode/skills/style-pack
  test -s "$out/references/anatomy.md"
  # The upstream description contains a colon followed by a space.
  substituteInPlace "$out/SKILL.md" --replace-fail $'\ndescription: ' $'\ndescription: >-\n  '
''
