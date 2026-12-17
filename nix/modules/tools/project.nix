{ pkgs }:
let
  pins = builtins.fromJSON (builtins.readFile ./project-pins.json);
  # The project shell isn't a Home Manager tool. Require the same reviewed
  # release records here before even adding a fetch to its build graph.
  readPolicy = path: fallback: if builtins.pathExists path then pkgs.lib.importJSON path else fallback;
  releases = readPolicy ../../policy/releases.json {};
  sources = readPolicy ../../policy/sources.json [];
  archive = pin:
    if (releases.${pin.url} or null) == pin && pkgs.lib.any (prefix: pkgs.lib.hasPrefix prefix pin.url) sources
    then pkgs.fetchurl { inherit (pin) url; sha256 = pin.hash; }
    else pkgs.runCommand "office-project-release-blocked" {} ''
      echo "Unapproved Office project release: ${pin.url}" >&2
      exit 1
    '';
  selected = (builtins.fromTOML (builtins.readFile ../../../mise.toml)).tools;
  binary = pname: pin:
    assert pin.version == selected.${pname};
    pkgs.stdenvNoCC.mkDerivation {
      inherit pname;
      inherit (pin) version;
      src = archive pin;
      passthru.provenance = pin;
      nativeBuildInputs = [ pkgs.unzip pkgs.autoPatchelfHook ];
      buildInputs = [ pkgs.stdenv.cc.cc.lib pkgs.zlib ];
      dontUnpack = true;
      dontStrip = true;
      installPhase = if pname == "bun" then ''
        unzip -q "$src"
        install -Dm755 bun-linux-x64/bun "$out/bin/bun"
      '' else ''
        tar xzf "$src"
        install -Dm755 "$(find . -type f -name pnpm -print -quit)" "$out/bin/pnpm"
      '';
      doInstallCheck = true;
      installCheckPhase = ''
        export HOME="$TMPDIR"
        test "$("$out/bin/${pname}" --version)" = "${pin.version}"
      '';
    };
in pkgs.mkShell {
  packages = with pkgs; [
    (binary "bun" pins.bun) (binary "pnpm" pins.pnpm)
    nodejs_26 jq sops age pre-commit git python3
  ];
  passthru.provenance = pins;
}
