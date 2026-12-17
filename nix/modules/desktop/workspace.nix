{ pkgs, lib, cfg }:
let
  rune = rec {
    source = "upstream-release";
    version = "5f247285e0524a0dce00b1ab65682428e6e19eb3";
    releaseDate = "2026-12-12T04:42:36Z";
    url = "https://codeload.github.com/anomalyco/rune/tar.gz/${version}";
    sha256 = "360bebcb1fb96dff3c435c160cadbfb93129bf5d00388d7ca407bed3b156c016";
  };
  pages = lib.imap0 (index: owner: {
    inherit owner;
    alias = "page${toString index}";
    path = cfg.pages.${owner};
  }) (lib.attrNames cfg.pages);
  entries = lib.concatMapStringsSep ", " (p: ''("${p.owner}", ${p.alias}::page())'') pages;
in pkgs.runCommand "office-desktop-workspace" {
  passthru.provenance = lib.optional (cfg.runeSource == null) rune;
} ''
  mkdir -p "$out/rune"
  ${if cfg.runeSource != null then ''
    cp -R ${cfg.runeSource}/. "$out/rune/"
  '' else ''
    tar xzf ${pkgs.fetchurl { inherit (rune) url sha256; }} --strip-components=1 -C "$out/rune"
  ''}
  test -s "$out/rune/crates/rune/Cargo.toml"
  cp -R ${../../../packages/desktop/app} "$out/app"
  cd "$out/app"
  chmod -R u+w .
  mkdir pages
  cp Cargo.template Cargo.toml
  ${lib.concatMapStrings (p: ''
    cp -R ${p.path} pages/${p.alias}
    name=$(${pkgs.bun}/bin/bun --no-env-file --config=/dev/null -e '
      const name = Bun.TOML.parse(await Bun.file("pages/${p.alias}/Cargo.toml").text()).package.name
      if (!/^[a-zA-Z0-9_-]+$/.test(name)) throw Error("Invalid page crate: ${p.owner}")
      console.log(name)')
    printf '\n[dependencies.${p.alias}]\npackage = "%s"\npath = "pages/${p.alias}"\n' "$name" >>Cargo.toml
  '') pages}
  echo "fn pages() -> Vec<(&'static str, Box<dyn office_ui::Page>)> { vec![${lib.escape ["\""] entries}] }" >src/pages.rs
''
