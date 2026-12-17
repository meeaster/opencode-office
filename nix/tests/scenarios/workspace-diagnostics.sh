owner
reject() {
  local needle=$1
  cat >office.nix <<EOF
{ ... }: {
  home = { username = "dev"; homeDirectory = "/home/dev"; stateVersion = "26.11"; };
  office.name = "personal";
  $2
}
EOF
  if build >"$HOME/problem" 2>&1; then fail "expected rejection: $needle"; fi
  grep -F "$needle" "$HOME/problem" || { tail -20 "$HOME/problem"; fail "$needle"; }
  pass "$needle"
}
reject "defined multiple times while it's expected to be unique." 'imports = [ { office.workspace.repos.clone = {}; } ]; office.workspace.repos.clone = {};'
reject "defined multiple times while it's expected to be unique." 'imports = [ { office.workspace.references.guide.url = "/data/guide"; } ]; office.workspace.references.guide.url = "/data/guide";'
reject "defined multiple times while it's expected to be unique." 'imports = [ { office.seeds.notes.source = ./work.nix; } ]; office.seeds.notes.source = ./work.nix;'
reject 'office.workspace.repos.../escape' 'office.workspace.repos."../escape" = {};'
reject 'office.workspace.repos.local' 'office.workspace.repos.local.ref = "main";'
reject 'office.workspace.references.unsafe' 'office.workspace.references.unsafe.url = "https://user@example.invalid/guide";'
reject 'office.workspace.references.guide.ref' 'office.workspace.references.guide = { url = "/data/guide"; ref = "main:refs/heads/main"; };'
