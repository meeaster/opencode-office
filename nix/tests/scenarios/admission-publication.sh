bun --no-install "$TESTS/fixtures/admission/publication.mjs"
(
  export FIXTURE
  FIXTURE=$(mktemp -d)
  trap 'rm -rf "$FIXTURE"' EXIT
  export PATH="$FIXTURE:$PATH"
  bun --no-install "$TESTS/fixtures/admission/ghcr.mjs"
)
