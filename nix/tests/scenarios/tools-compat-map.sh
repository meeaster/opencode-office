nix eval --impure --json --expr '
  let office = builtins.getFlake "git+file:///src";
  in import /src/nix/modules/tools/mapping.nix {
    pkgs = import office.inputs.nixpkgs {};
  }
' >/out/tool-map.json
jq -e '
  (.tools | length == 37 and has("zig")) and
  (.tools.zig.variants | length == 2) and
  all(.tools[].variants[]; .baseline and .shipped and .source and .difference and
    (.consumers | length > 0) and (.executables | length > 0)) and
  (.floors | length == 22 and all(.[]; .satisfied and (.bins | length > 0)))' /out/tool-map.json
pass "37 tool comparisons, 38 selections and 22 package floors"
nix eval --no-update-lock-file --json "$OFFICE#devShells.x86_64-linux.default.provenance" >/out/project-pins.json
jq -e 'length == 2 and all(.[]; .metadataUrl and .releaseDate and (.hash | length == 64))' /out/project-pins.json
pass "shell exposes both release pins"
