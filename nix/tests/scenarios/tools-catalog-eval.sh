# Evaluation only. tools-catalog builds and runs this same configuration.
owner
sed -i '1s/{ lib, ... }/{ lib, pkgs, inputs, ... }/;2i\  office.catalog = builtins.attrNames (import (inputs.office + "/nix/modules/tools/catalog.nix") { inherit pkgs; });' office.nix
nix eval --no-update-lock-file --json .#homeConfigurations.personal.config.office.manifest.tools > tools.json
jq -r 'to_entries[] | [.key,.value.version,.value.provenance.source,(.value.bins|keys|join(","))] | @tsv' tools.json
jq -e 'length == 56 and all(.[]; (.version | length > 0) and .provenance.version == .version and (.provenance.source == "nixpkgs" or (.provenance.releaseDate and .provenance.hash and .provenance.url)))' tools.json
pass "whole catalog resolves with versions and provenance"
