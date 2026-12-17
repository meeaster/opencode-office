# Keep the standalone flake package on locked nixpkgs. The Home Manager
# module selects a consumer lock when this release is below its floor.
{ opencode }: opencode
