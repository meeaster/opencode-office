{ lib }:
let
  ledger = if builtins.hashFile "sha256" ./ledger.json == lib.removeSuffix "\n" (builtins.readFile ./ledger.sha256)
    then lib.importJSON ./ledger.json else throw "modified admission ledger";
  admitted = url: integrity: let r = ledger.${url} or {}; in
    if r.url or null == url && r.integrity or null == integrity &&
       r.verdict or null == "allowed" && r.sfw or null == "1.16.0" &&
       r ? admitted && r ? releaseDate
    then true else throw "Missing or mismatched Socket Firewall ledger entry: ${url}";
  packages = lib.importJSON ./packages.json;
in {
  inherit admitted;
  npm = lock: lib.all (p: admitted p.resolved p.integrity)
    (lib.attrValues (removeAttrs (lib.importJSON lock).packages [ "" ]));
  crate = name: version: hash:
    let
      lock = ./. + "/${name}.lock";
      pins = (builtins.fromTOML (builtins.readFile lock)).package;
      covered = p:
        if !(p ? source) then p.name == name && p.version == version
        else p.source == "registry+https://github.com/rust-lang/crates.io-index" &&
          admitted "https://static.crates.io/crates/${p.name}/${p.name}-${p.version}.crate" p.checksum;
    in assert admitted "https://static.crates.io/crates/${name}/${name}-${version}.crate" hash;
       assert lib.all covered pins;
       lock;
  npmPin = name:
    let p = packages.${name};
    in assert admitted p.url p.integrity; {
      inherit (p) source version url releaseDate;
      hash = p.integrity;
    };
}
