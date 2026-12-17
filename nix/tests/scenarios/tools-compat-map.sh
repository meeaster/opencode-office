nix eval --impure --json --expr '
  let office = builtins.getFlake "git+file:///src";
  in import /src/nix/modules/tools/mapping.nix {
    pkgs = import office.inputs.nixpkgs {};
  }
' >/out/tool-map.json
jq -e '
  (.tools | length == 35 and has("zig")) and
  (.intentionalRemovals == ["openwiki","terminal-control"]) and
  (.tools.zig.variants | length == 1) and
  all(.tools[].variants[]; .baseline and .shipped and .source and .difference and
    (.consumers | length > 0) and (.executables | length > 0)) and
  (.floors | length == 22 and all(.[]; .satisfied and (.bins | length > 0)))' /out/tool-map.json
pass "35 required tools, two intentional removals and 22 package floors"
nix eval --no-update-lock-file --json "$OFFICE#devShells.x86_64-linux.default.provenance" >/out/project-pins.json
jq -e 'length == 2 and all(.[]; .metadata and .releaseDate and (.hash | length == 64))' /out/project-pins.json
pass "shell exposes both release pins"
