# Simulated GitHub API and a tiny stand-in for the second nixpkgs input. Real
# profile admission, cache-only Nix fetch, timer transaction and activation.
ssl=$(nix build --no-link --print-out-paths --impure --expr '(builtins.getFlake "git+file:///src").inputs.nixpkgs.legacyPackages.x86_64-linux.openssl.bin')
"$ssl/bin/openssl" req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=api.github.com \
  -addext subjectAltName=DNS:api.github.com -keyout key -out cert 2>/dev/null
# The locked stable inputs, served back from the store under their own revisions.
nix flake archive --json git+file:///src >inputs.json
export NODE_EXTRA_CA_CERTS="$HOME/cert" NIX_CACHE_HOME="$HOME/forge-cache"
cat /etc/ssl/certs/ca-certificates.crt cert >ca
export NIX_SSL_CERT_FILE="$HOME/ca"
# With a token, Nix fetches github: inputs from the simulated API host.
export NIX_CONFIG+=$'\naccess-tokens = github.com=fixture'
git init -q tools
cat >tools/default.nix <<'NIX'
{ system, config ? {}, overlays ? [] }:
let
  version = builtins.replaceStrings [ "\n" ] [ "" ] (builtins.readFile ./version);
  broken = builtins.pathExists ./broken;
  # A build input of one package, with a download the profile never declares.
  source = derivation {
    name = "probe-source"; inherit system; builder = "/bin/sh"; args = [ "-c" "echo x >$out" ];
    outputHashMode = "flat"; outputHashAlgo = "sha256"; outputHash = builtins.hashString "sha256" "x\n";
  };
  probe = derivation {
    name = "probe-${version}"; inherit system; builder = "/bin/sh"; args = [ "-c" "echo ${source} >$out" ];
  };
  make = name: derivation {
    name = "${name}-${version}";
    inherit probe;
    inherit system;
    builder = "/bin/sh";
    # A warm test store must not already hold a later run's outputs.
    nonce = builtins.readFile ./nonce;
    args = [ "-c" ''
      export PATH=/nix/var/nix/profiles/default/bin
      echo ${name}-${version} >>/home/dev/built
      mkdir -p $out/bin $out/share/nix-direnv
      printf '#!/bin/sh\necho ${version}\n' >$out/bin/${name}
      chmod +x $out/bin/${name}
      ${if broken && name == "ffmpeg" then "rm $out/bin/${name}" else ""}
    '' ];
  } // { inherit version probe; };
in builtins.listToAttrs (map (name: { inherit name; value = make name; }) [ "ffmpeg" "sqlite" "git-filter-repo" "nix-direnv" ])
NIX
echo '{ outputs = _: { }; }' >tools/flake.nix
git init -q ticker
release() { (cd "$HOME/$1"; echo "$2" >version; commit "$2"); }
# Stands in for Hydra: put a revision's outputs in the store, or leave them missing.
cache() {
  nix build --impure --no-link --expr "let p = import $HOME/tools { system = \"x86_64-linux\"; }; in builtins.attrValues p"
}
cat /proc/sys/kernel/random/uuid >tools/nonce
release tools 1
release ticker 1
cache
cat >forge.mjs <<'JS'
import { execFileSync } from "node:child_process"
import { existsSync } from "node:fs"
const repos = {"NixOS/nixpkgs":["tools","nixos-unstable"],"example/ticker":["ticker","HEAD"]}
const locked = (await globalThis.Bun.file("/src/flake.lock").json()).nodes
const archived = (await globalThis.Bun.file("inputs.json").json()).inputs
const events = await globalThis.Bun.file("/src/nix/policy/git.json").json()
const stored = Object.fromEntries(["nixpkgs","home-manager"].map(id => [locked[id].locked.rev, archived[id].path]))
const git = (repo,...args) => execFileSync("git",["-C",repo,...args])
globalThis.Bun.serve({
  hostname:"127.0.0.1",port:443,tls:{key:globalThis.Bun.file("key"),cert:globalThis.Bun.file("cert")},
  async fetch(req) {
    const {pathname} = new URL(req.url)
    if (pathname === "/repos/anomalyco/opencode/releases") {
      if (!await globalThis.Bun.file("opencode-release").exists()) return Response.json([])
      const pin = (await globalThis.Bun.file("/src/nix/tests/fixtures/n3/new.json").json()).tools.opencode
      const {url,hash} = pin.systems["x86_64-linux"]
      return Response.json([{tag_name:"v"+pin.version,draft:false,prerelease:false,published_at:pin.published,
        assets:[{name:url.split("/").pop(),created_at:pin.published,browser_download_url:url,
          digest:"sha256:"+Buffer.from(hash.slice(7),"base64").toString("hex")}]}])
    }
    const tree = stored[pathname.split("/tarball/")[1]]
    if (tree) {
      return new Response(execFileSync("tar",["-czf","-","-C",tree,"--transform","s,^\\.,source,","."],{maxBuffer:1024**3}))
    }
    // Asset evidence for the applied and candidate OpenCode releases.
    const tag = /^\/repos\/anomalyco\/opencode\/releases\/tags\/v(2\.5\.[01])$/.exec(pathname)
    if (tag) {
      const file = tag[1] === "2.5.0" ? "old.json" : "new.json"
      const pin = (await globalThis.Bun.file("/src/nix/tests/fixtures/n3/" + file).json()).tools.opencode
      const {url,hash} = pin.systems["x86_64-linux"]
      return Response.json({draft:false,published_at:pin.published,assets:[{browser_download_url:url,
        created_at:pin.published,digest:"sha256:"+Buffer.from(hash.slice(7),"base64").toString("hex")}]})
    }
    const event = Object.entries(events).find(([, item]) => item.metadata === "https://api.github.com" + pathname)
    if (event) {
      const [owner, repo, rev] = event[0].slice(7).split("/")
      return Response.json({repository:{full_name:owner + "/" + repo},head_sha:rev,created_at:event[1].time})
    }
    const compare = /^\/repos\/([^/]+\/[^/]+)\/compare\/[^/]+\.\.\.([0-9a-f]{40})$/.exec(pathname)
    if (compare && Object.hasOwn(events, `github:${compare[1]}/${compare[2]}`)) {
      return Response.json({status:"behind",merge_base_commit:{sha:compare[2]}})
    }
    const match = /^\/repos\/([^/]+\/[^/]+)\/(.+)$/.exec(pathname)
    const repo = match && repos[match[1]]
    if (!repo) return new Response("unexpected request",{status:404})
    const [dir,branch] = repo, path = match[2]
    if (dir === "tools" && existsSync("outage")) return new Response("unavailable",{status:429})
    const history = git(dir,"log","--format=%H %cI").toString().trim().split("\n").map(line => {
      const [sha,date] = line.split(" ")
      return {sha,commit:{committer:{date:new Date(date).toISOString().replace(".000Z","Z")}}}
    })
    if (path === "commits") return Response.json(history)
    const [kind,value] = path.split("/")
    const found = history.find(c => c.sha === value)
    if (kind === "commits" && found) return Response.json(found)
    if (kind === "tarball" && found) {
      return new Response(git(dir,"archive","--format=tar.gz","--prefix=source/",value),{headers:{"content-type":"application/gzip"}})
    }
    const [base,rev] = path.replace("compare/","").split("...")
    if (kind === "compare" && base === branch && history.some(c => c.sha === rev)) {
      return Response.json({status:"behind",merge_base_commit:{sha:rev}})
    }
    // The real locked nixpkgs revision is on the stable branch, not in the stand-in.
    if (kind === "compare" && base === "nixos-26.11" && !history.some(c => c.sha === rev)) {
      return Response.json({status:"behind",merge_base_commit:{sha:rev}})
    }
    return Response.json({status:"diverged",merge_base_commit:{sha:"0".repeat(40)}})
  },
})
await globalThis.Bun.write("listening","ready")
JS
bun --no-install forge.mjs &
server=$!
trap 'kill "$server" 2>/dev/null || :' EXIT
timeout 10 bash -c 'until test -f "$HOME/listening"; do sleep .05; done'

mkdir config
cd config
cp -R /src/{flake.nix,flake.lock,nix,packages} .
cp nix/template/office.nix .
cp "$TESTS/fixtures/n3/old.json" tools.lock.json
cat >automatic.nix <<'NIX'
{ pkgs, inputs, ... }:
let tools = import inputs.tools.outPath { inherit (pkgs.stdenv.hostPlatform) system; };
in {
  office.policy.sources.flakes = [ "github:example/ticker" ];
  office.toolsLock = ./tools.lock.json;
  office.opencode.enable = true;
  office.tools.opencode.source = "upstream";
  office.tools.ffmpeg = { stock = tools.ffmpeg; bins = [ "ffmpeg" ]; floors.fixture = "0"; };
  office.update = {
    directory = "/home/dev/config"; mode = "automatic";
    inputs = { tools = "NixOS/nixpkgs"; ticker = "example/ticker"; };
    automaticInputs = [ "tools" ];
  };
}
NIX
sed -i '/^  inputs = {/a\    tools.url = "github:NixOS/nixpkgs/nixos-unstable";\n    ticker = { url = "github:example/ticker"; flake = false; };
s/outputs = { self,/outputs = inputs@{ tools, ticker, self,/
/^      overlays.default/i\      homeConfigurations.personal = self.lib.mkOffice { inherit inputs; modules = [ ./office.nix ./automatic.nix ]; };' flake.nix
cat >"$HOME/time.mjs" <<'JS'
import {readFileSync} from "node:fs"
const now = Number(readFileSync("/home/dev/now","utf8"))
Date.now = () => now
JS
sed -i 's|--config=/dev/null|--config=/dev/null --preload /home/dev/time.mjs|' nix/pkgs/office.nix
now=$(date +%s%3N)
advance() { now=$((now+$1*3600000)); echo "$now" >"$HOME/now"; }
advance 0
git init -q
git add .
nix flake lock --override-input tools "git+file://$HOME/tools" --override-input ticker "git+file://$HOME/ticker"
jq '.nodes.tools |= (.original={type:"github",owner:"NixOS",repo:"nixpkgs",ref:"nixos-unstable"} |
      .locked=({type:"github",owner:"NixOS",repo:"nixpkgs"} + (.locked|{narHash,lastModified,rev}))) |
    .nodes.ticker |= (.original={type:"github",owner:"example",repo:"ticker"} |
      .locked=(.original + (.locked|{narHash,lastModified,rev})))' flake.lock >tmp
mv tmp flake.lock
commit baseline
# The baseline release predates this collection; stage its real bytes directly.
nix-prefetch-url --name source "$(jq -er '.tools.opencode.systems["x86_64-linux"].url' tools.lock.json)" >/dev/null
activate
state=$(jq -r .stateDir "$MANIFEST")
last=$state/updates/last.json
rev() { jq -r ".nodes.$1.locked.rev" flake.lock; }
head_of() { git -C "$HOME/$1" rev-parse HEAD; }
stable=$(jq -S '{nixpkgs:.nodes.nixpkgs, hm:.nodes["home-manager"]}' flake.lock)
kept_stable() { test "$(jq -S '{nixpkgs:.nodes.nixpkgs, hm:.nodes["home-manager"]}' flake.lock)" = "$stable"; }
timer() { office update --timer; }
# The adopted revisions need their own first observation.
office policy admit ".#personal" --json >/out/first.json && fail "admitted unobserved inputs"
advance 72
office policy admit ".#personal" --json >/out/baseline.json || { jq .reasons /out/baseline.json; fail "baseline admission"; }

one=$(rev tools)
release tools 2
cache
timer
jq -e '.status=="deferred" and (.outcomes["input tools"]|startswith("deferred: eligible from "))' "$last"
test "$(rev tools)" = "$one"
advance 72
# A controller that doesn't name the input gives it stable-branch rules.
cp flake.lock "$HOME/old-lock"
jq --arg rev "$(head_of tools)" --arg hash "$(nix flake prefetch --json "git+file://$HOME/tools" | jq -r .hash)" \
  '.nodes.tools.locked |= (.rev=$rev | .narHash=$hash)' "$HOME/old-lock" >flake.lock
jq 'del(.update.automaticInputs)' "$MANIFEST" >"$HOME/unnamed.json"
if OFFICE_MANIFEST="$HOME/unnamed.json" office policy admit ".#personal" --json >/out/unnamed.json; then fail "unnamed input used nixos-unstable"; fi
jq -e 'any(.reasons[]; startswith("input tools: ") and contains("not reachable"))' /out/unnamed.json
cp "$HOME/old-lock" flake.lock
jq --arg rev "$(head_of tools)" '.nodes.tools.locked |= (.rev=$rev | .narHash="sha256-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=")' "$HOME/old-lock" >flake.lock
if office policy admit ".#personal" --json >/out/hash.json; then fail "accepted a wrong tree hash"; fi
jq -e 'any(.reasons[]; startswith("input tools: ") and contains("differ from the locked revision"))' /out/hash.json
pass "a wrong narHash for the automatic input is refused"
cp "$HOME/old-lock" flake.lock
timer
jq -e '.status=="updated" and .outcomes["input tools"]=="updated"' "$last"
test "$(rev tools)" = "$(head_of tools)"
kept_stable
test "$(ffmpeg)" = 2
jq -e '.update.reviewedLocks==[]' "$MANIFEST"
office policy check --json | jq -e '.ok'
pass "the named input advances on the timer without reviewedLocks; stable inputs unchanged"

two=$(rev tools)
# Cached and admissible, but the expected executable is missing.
touch "$HOME/tools/broken"
release tools 2.9
cache
timer
advance 72
timer
jq -e '.status=="deferred" and (.outcomes["input tools"]|startswith("skipped: trial build failed"))' "$last"
touch "$HOME/opencode-release"
timer
jq -e '.status=="updated" and .outcomes["pin opencode"]=="updated" and
  (.outcomes["input tools"]|startswith("skipped: trial build failed"))' "$last"
test "$(rev tools)" = "$two"
cmp tools.lock.json "$TESTS/fixtures/n3/new.json"
test "$(ffmpeg)" = 2
pass "a revision that fails to build keeps the old one while the tool update applies"

rm "$HOME/tools/broken"
cp "$TESTS/fixtures/n3/old.json" tools.lock.json
commit "older opencode"
activate
rm "$HOME/opencode-release"
release tools 3
timer
advance 72
touch "$HOME/opencode-release"
timer
jq -e '.status=="updated" and .outcomes["pin opencode"]=="updated" and
  (.outcomes["input tools"]|startswith("skipped: could not fetch the automatic packages"))' "$last"
test "$(rev tools)" = "$two"
cmp tools.lock.json "$TESTS/fixtures/n3/new.json"
test "$(ffmpeg)" = 2
if grep -q -- '-3$' "$HOME/built"; then fail "built a cache miss locally"; fi
office status --json | jq -e '.updates.last.outcomes["input tools"]|startswith("skipped:")'
pass "cache miss keeps the old revision, compiles nothing and lets the tool update proceed"
cache
timer
jq -e '.status=="updated" and .outcomes["input tools"]=="updated"' "$last"
test "$(ffmpeg)" = 3
pass "the revision is taken once its outputs are cached"

version=5
for missing in ffmpeg sqlite git-filter-repo nix-direnv; do
  had=$(rev tools)
  release tools "$version"
  nix build --impure --no-link --expr "let p = import $HOME/tools { system = \"x86_64-linux\"; }; in builtins.attrValues (removeAttrs p [ \"$missing\" ])"
  timer
  advance 72
  timer
  jq -e '.outcomes["input tools"]|startswith("skipped: could not fetch the automatic packages")' "$last"
  test "$(rev tools)" = "$had"
  if grep -qx "$missing-$((version))" "$HOME/built"; then fail "built $missing locally"; fi
  version=$((version+1))
done
cache
timer
pass "each of the four packages missing on its own keeps the old revision"

three=$(rev tools)
ticker=$(rev ticker)
release ticker 2
release tools 4
cache
timer
advance 72
if timer; then fail "advanced a second input without review"; fi
jq -e '.status=="blocked" and (.outcomes["input ticker"]|contains("needs review"))' "$last"
test "$(rev ticker)" = "$ticker"
test "$(rev tools)" = "$three"
hash=$(jq -er '.outcomes["input ticker"]|capture("sha256 (?<hash>[a-f0-9]{64})").hash' "$last")
sed -i "s|    automaticInputs = \[ \"tools\" \];|&\n    reviewedLocks = [ \"$hash\" ];|" automatic.nix
commit approved
activate
timer
# The review covers the lock without the automatic change, so that follows on the next run.
jq -e '.status=="updated" and .outcomes["input ticker"]=="updated" and (.outcomes["input tools"]|startswith("skipped:"))' "$last"
test "$(rev ticker)" = "$(head_of ticker)"
test "$(rev tools)" = "$three"
timer
jq -e '.status=="updated" and .outcomes["input tools"]=="updated"' "$last"
test "$(rev tools)" = "$(head_of tools)"
kept_stable
pass "another input still needs review; its digest doesn't depend on the automatic input"

# GitHub is unavailable for the applied revision; its observation is mature.
touch "$HOME/outage"
office policy admit ".#personal" --json >/out/outage.json || { jq .reasons /out/outage.json; fail "outage blocked an applied revision"; }
if office policy admit ".#personal" --json --verify-metadata >/out/verify.json; then fail "explicit verification used saved evidence"; fi
jq -e 'any(.reasons[]; startswith("input tools: ") and contains("HTTP 429"))' /out/verify.json
rm "$HOME/outage"
pass "an outage does not block an applied automatic revision; explicit verification stays live"

sed -i 's|automaticInputs = \[ "tools" \];|automaticInputs = [ "ticker" ];|' automatic.nix
if nix eval --raw .#homeConfigurations.personal.activationPackage.drvPath >log 2>&1; then fail "named a non-nixpkgs input"; fi
grep -F 'name NixOS/nixpkgs entries' log
pass "evaluation refuses an automatic input from another repository"
