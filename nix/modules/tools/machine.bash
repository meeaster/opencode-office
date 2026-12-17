set -euo pipefail
export CHECKPOINT_DISABLE=1 WRANGLER_SEND_METRICS=false CI=true NO_COLOR=1
export GOTOOLCHAIN=local GOPROXY=off UV_OFFLINE=1 UV_PYTHON_DOWNLOADS=never
export npm_config_offline=true PNPM_DISABLE_SELF_UPDATE_CHECK=1
check() {
  echo "$1" >>"$HOME/verified"
  echo "PASS: $1 — $2"
}

mkdir js
cd js
echo '{"name":"answer","version":"1.0.0","scripts":{"answer":"node answer.js"}}' >package.json
echo 'console.log(6*7)' >answer.js
test "$(npm pkg get name)" = '"answer"'
test "$(node answer.js)" = 42
check node "npm manifest and Node execution"
echo 'const n: number = 42; console.log(n)' >answer.ts
bun build answer.ts --outfile=bundle.js
test "$(bun bundle.js)" = 42
check bun "compile and execute TypeScript"
test "$(pnpm --silent run answer)" = 42
check pnpm "run a package script"
cd ..

mkdir py
cd py
echo 'import json; print(json.loads("[42]")[0])' >answer.py
test "$(python3 answer.py)" = 42
check python "JSON parser"
printf '[project]\nname="fixture"\nversion="1.0.0"\nrequires-python=">=3.11"\n' >pyproject.toml
uv lock --offline
uv sync --frozen --offline
test "$(.venv/bin/python answer.py)" = 42
check uv "frozen local Python environment"
cd ..

printf 'package main\nimport "fmt"\nfunc main(){fmt.Println(42)}\n' >answer.go
CGO_ENABLED=0 go build -o answer answer.go
test "$(./answer)" = 42
check go "compile and run"
cargo new --offline --lib library
cd library
echo 'pub fn value() -> String { String::from("answer") }' >src/lib.rs
rustfmt src/lib.rs
cargo clippy --offline -- -D warnings
cargo build --offline --target x86_64-pc-windows-msvc
test -s target/x86_64-pc-windows-msvc/debug/liblibrary.rlib
cd ..
check rust "format, lint and cross-compile Windows std library"

mkdir tree
printf 'answer\n42\n' >tree/answer.txt
echo '42' >tree/skip.log
echo '*.log' >tree/.ignore
rg --json --line-number --hidden -g '*.txt' '42' tree >matches
jq -se 'map(select(.type=="match")) | length == 1 and .[0].data.line_number == 2' matches
test "$(rg --files --hidden -g '!.*' tree)" = tree/answer.txt
check ripgrep "JSON match, file list, glob and ignore rules"
jq -e '.tools.jq.bins.jq | startswith("/nix/store/")' "$MANIFEST"
check jq "active manifest"
test "$(fd -t f -e txt answer tree)" = tree/answer.txt
check fd "filter by type and extension"
test "$(sqlite3 test.db 'create table t(n); insert into t values(21); select 2*n from t;')" = 42
check sqlite "write and read"
printf 'name "demo"\nflag "--answer"\n' >demo.kdl
usage generate completion bash demo -f demo.kdl >completion
grep -q demo completion
check usage "Bash completion from KDL"
echo '{"id":"local","title":"Fixture","extractor":"generic","webpage_url":"https://example.invalid/local","url":"https://example.invalid/a.mp4","ext":"mp4"}' >info.json
test "$(yt-dlp --ignore-config --simulate --load-info-json info.json --print title)" = Fixture
check yt-dlp "parse local download metadata"
gdu --non-interactive --no-color --no-progress --no-unicode tree >sizes
grep -F answer.txt sizes
grep -F skip.log sizes
check gdu "noninteractive directory scan"

echo 'export fn answer() i32 { return 42; }' >answer.zig
for compiler in zig zig-0.15; do
  "$compiler" build-obj answer.zig -femit-bin="$compiler.o"
  test -s "$compiler.o"
done
check zig "compile with default and parallel 0.15"
mkdir infra
cd infra
printf 'terraform {\n required_version = ">= 1.17, < 2"\n}\noutput "answer" { value = 42 }\n' >main.tf
terraform validate -json >validate
jq -e '.valid' validate
check terraform "validate required_version"
echo 'inputs = { answer = 42 }' >terragrunt.hcl
terragrunt hcl validate
check terragrunt "validate HCL"
tflint --format=json >lint
jq -e '.errors == []' lint
check tflint "lint Terraform"
cd ..

kind completion bash >kind.bash
grep -q 'complete .*kind' kind.bash
check kind "generate shell completion"
mkdir -p chart/templates
printf 'apiVersion: v2\nname: fixture\nversion: 0.1.0\n' >chart/Chart.yaml
printf 'apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: {{ .Release.Name }}\n' >chart/templates/config.yaml
helm template example chart >manifest.yaml
grep -F 'name: example' manifest.yaml
check helm "template release name"
echo '{"type":"object","required":["metadata"]}' >schema.json
kubeconform -schema-location "$PWD/schema.json" -summary manifest.yaml >summary
grep -F 'Valid: 1' summary
check kubeconform "local schema"
flux create source git sample --url=https://example.invalid/git --branch=main --export >source.yaml
grep -F 'kind: GitRepository' source.yaml
check flux2 "export GitOps manifest"
mkdir -p "$HOME/.config/k9s"
echo 'k9s: {refreshRate: 5}' >"$HOME/.config/k9s/config.yaml"
k9s info >paths
grep -F "$HOME/.config/k9s/config.yaml" paths
check k9s "resolve configuration paths"

echo 'if true;then echo ok;fi' | shfmt >formatted
grep -Fx 'if true; then echo ok; fi' formatted
check shfmt "normalize shell syntax"
echo 'const x={answer:42}' >format.js
oxfmt --write format.js
grep -F 'answer: 42' format.js
check oxfmt "format JS"
yamllint -d relaxed manifest.yaml
check yamllint "lint templated YAML"
echo '# Fixture' | glow -s notty - >rendered
grep -F Fixture rendered
check glow "render Markdown"
magick -size 8x4 xc:blue -resize 50% tiny.png
test "$(magick identify -format '%wx%h' tiny.png)" = 4x2
check imagemagick "generate and resize PNG"
ffmpeg -loglevel error -i tiny.png -c:v ffv1 tiny.mkv
test "$(ffprobe -v error -show_entries stream=codec_name -of csv=p=0 tiny.mkv)" = ffv1
check ffmpeg "encode and probe"
mkdir repo
cd repo
git init -q
touch keep remove
git add .
git commit -qm fixture
git-filter-repo --force --invert-paths --path remove
test "$(git ls-tree --name-only HEAD)" = keep
cd ..
check git-filter-repo "rewrite disposable history"

mkdir worker
cd worker
echo '{"name":"fixture","main":"index.js","compatibility_date":"2025-01-01"}' >wrangler.json
echo 'export default { fetch() { return new Response("fixture-response") } }' >index.js
wrangler deploy --dry-run --outdir dist
grep -F fixture-response dist/index.js
check wrangler "bundle a local Worker without deploying"
cd ..
mkdir ui
cd ui
echo '{"name":"fixture","homepage":"https://example.invalid","items":[{"name":"answer","type":"registry:lib","files":[{"path":"answer.ts","type":"registry:lib"}]}]}' >registry.json
echo 'export const answer = 42' >answer.ts
shadcn build registry.json
jq -e '.files[0].content | contains("answer = 42")' public/r/answer.json
test -d public/r
check shadcn "build local registry"
cd ..
xurl completion bash >xurl.bash
grep -F 'complete -o default -F __start_xurl xurl' xurl.bash
check xurl "generate shell completion"

# A disposable gh endpoint: require a real search using the configured page size.
mkdir fake
cat >fake/gh <<'SH'
#!/bin/sh
case "$1 $2" in
  'api user') echo '{"login":"fixture"}' ;;
  'api graphql')
    printf '%s\n' "$@" >>"$HOME/search"
    echo '{"data":{"search":{"nodes":[],"issueCount":0,"pageInfo":{"hasNextPage":false,"endCursor":null}}}}' ;;
  *) exit 1 ;;
esac
SH
chmod +x fake/gh
# The nixpkgs launcher hardwires its own gh ahead of PATH. Exercise the
# installed UI entry point with the mock endpoint in this fixture only.
ghui_bin=$(jq -er '.tools.ghui.bins.ghui' "$MANIFEST")
export UI=${ghui_bin%/bin/ghui}/lib/ghui/dist/index.js
PATH="$PWD/fake:$PATH" TERM=xterm-256color GHUI_PR_PAGE_SIZE=7 timeout 15 \
  python3 /src/nix/modules/tools/ghui.py
grep -Fx first=7 "$HOME/search"
check ghui "PTY sends paged search to a fixture gh"

if [[ $1 == 37 ]]; then
  source /src/nix/modules/tools/native.bash
fi
