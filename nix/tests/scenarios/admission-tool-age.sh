mkdir candidate
cp -R /src/{flake.nix,flake.lock,nix,packages} candidate/
cd candidate
sed -i '/^      overlays.default/i\
      homeConfigurations.test = self.lib.mkOffice { inputs = { inherit self; }; modules = [ ./nix/template/office.nix {\
        office.browser.enable = true; office.tools.browse.minAgeHours = 0;\
      } ]; };\
      homeConfigurations.switch = self.lib.mkOffice { inputs = { inherit self; }; modules = [ ./nix/template/office.nix {\
        office.browser.enable = true; office.toolsLock = ./tools.lock.json;\
        office.tools.browse = { minAgeHours = 0; source = "upstream"; };\
      } ]; };\
      homeConfigurations.unset = self.lib.mkOffice { inputs = { inherit self; }; modules = [ ./nix/template/office.nix {\
        office.browser.enable = true; office.toolsLock = ./tools.lock.json; office.tools.browse.source = "upstream";\
      } ]; };' flake.nix
# The publisher channel's lock for the release the packaged recipe already pins.
echo '{"version":1,"tools":{}}' >tools.lock.json
git init -q; git add -A
export OFFICE_MANIFEST="$HOME/applied"
nix eval --offline --no-update-lock-file --json .#homeConfigurations.test.config.office.manifest >"$OFFICE_MANIFEST"
jq -e '.tools.browse.minAgeHours==0 and .tools["agent-browser"].minAgeHours==null' "$OFFICE_MANIFEST"
sri=$(nix hash convert --hash-algo sha256 --to sri "$(jq -r .tools.browse.provenance.sha256 "$OFFICE_MANIFEST")")
jq --arg hash "$sri" '.tools.browse.provenance | {version:1,tools:{browse:{version,published:.releaseDate,
  systems:{"x86_64-linux":{url,$hash}}}}}' "$OFFICE_MANIFEST" >tools.lock.json
commit reviewed
# Simulate confirmation now with no publication feed. Only staging reads the payload.
cat >"$HOME/fixture.js" <<'JS'
const real = globalThis.fetch
const events = await Bun.file("/src/nix/policy/git.json").json()
globalThis.fetch = async (url, options = {}) => {
  if (url.startsWith("https://anoma.ly/release/browse/files/") && !options.method) return real(url, options)
  if (url.startsWith("https://anoma.ly/release/browse/files/") && options.method === "HEAD") return new Response()
  if (url === "https://anoma.ly/release/browse/cli/stable.json") return new Response(null, {status: 404})
  const event = Object.entries(events).find(([, item]) => item.metadata === url)
  if (event) {
    const [owner, repo, rev] = event[0].slice(7).split("/")
    return Response.json({base:{repo:{full_name:owner + "/" + repo}},repository:{full_name:owner + "/" + repo},
      head_sha:rev,merge_commit_sha:rev,created_at:event[1].time,merged_at:event[1].time})
  }
  const compare = /^https:\/\/api\.github\.com\/repos\/([^/]+\/[^/]+)\/compare\/[^/]+\.\.\.([0-9a-f]{40})\?per_page=1$/.exec(url)
  if (compare && Object.hasOwn(events, `github:${compare[1]}/${compare[2]}`)) {
    return Response.json({status:"behind",merge_base_commit:{sha:compare[2]}})
  }
  throw Error("unexpected network: " + url)
}
JS
policy() {
  bun --no-install --no-env-file --preload "$HOME/fixture.js" /src/nix/helper/main.ts policy "$@" --json >"$HOME/report"
}
reject() {
  local reason=$1; shift
  if OFFICE_MANIFEST="$HOME/modified" policy "$@"; then fail "accepted $reason"; fi
  jq -e --arg reason "$reason" 'any(.reasons[]; contains($reason))' "$HOME/report" || { cat "$HOME/report"; fail "$reason"; }
}
jq 'del(.tools.browse.minAgeHours)' "$OFFICE_MANIFEST" >"$HOME/modified"
reject "younger than 72 hours" admit .#test
policy admit .#test || { cat "$HOME/report"; fail "explicit zero"; }
jq -e '.ok and .tools.browse.status=="admitted"' "$HOME/report"
policy check || { cat "$HOME/report"; fail "applied check"; }
pass "simulated fresh Browse observation: candidate alone cannot waive 72h; trusted zero admits and audits"
jq 'del(.tools.browse.minAgeHours)' "$OFFICE_MANIFEST" >"$HOME/modified"
reject "younger than 72 hours" admit .#switch
if policy admit .#unset; then fail "switch without the candidate's zero"; fi
jq -e 'any(.reasons[]; contains("younger than 72 hours"))' "$HOME/report"
policy admit .#switch || { jq .reasons "$HOME/report"; fail "explicit zero across the channel switch"; }
jq -e '.ok and .tools.browse.status=="admitted" and any(.paths[]; .classes|index("staged"))' "$HOME/report"
pass "channel switch keeps the stricter configured wait"
jq '.tools.browse.provenance.dependencies=[.tools.browse.provenance]' "$OFFICE_MANIFEST" >"$HOME/modified"
reject "dependency 1" check
jq '.tools.other=(.tools.browse | del(.minAgeHours))' "$OFFICE_MANIFEST" >"$HOME/modified"
reject "younger than 72 hours" check
jq '.tools.browse.provenance.sha256=("0"*64)' "$OFFICE_MANIFEST" >"$HOME/modified"
reject "changed release hash" check
jq '.tools.browse.provenance.url="https://example.invalid/file"' "$OFFICE_MANIFEST" >"$HOME/modified"
reject "unapproved release URL" check
pass "age exception excludes other tools and dependencies; hash and source still required"

# A move between the packaged release and the publisher channel waits only the tool's own time.
jq '.tools.browse.minAgeHours=24' "$OFFICE_MANIFEST" >"$HOME/modified"
reject "younger than 24 hours" admit .#switch
# Simulated publisher feed: this exact release appeared 48 hours ago.
jq '.tools.browse.provenance | {schema:1,app:"browse",artifact:"cli",channel:"stable",published_at:(now-172800|floor|todate),
  release:{version,targets:{"linux-x64-baseline-musl":{url:(.url|sub("^https://anoma.ly";"")),sha256:(.url|split("/")[-2])}}}}' \
  "$OFFICE_MANIFEST" >"$HOME/feed"
sed -i 's|return new Response(null, {status: 404})|return new Response(await Bun.file(process.env.HOME + "/feed").text())|' "$HOME/fixture.js"
OFFICE_MANIFEST="$HOME/modified" policy admit .#switch || { jq .reasons "$HOME/report"; fail "verified time across the move"; }
jq -e '.ok and .tools.browse.status=="admitted"' "$HOME/report"
reject "younger than 72 hours" admit .#unset
nix eval --offline --no-update-lock-file --json .#homeConfigurations.switch.config.office.manifest |
  jq '.tools.browse.minAgeHours=24' >"$HOME/modified"
OFFICE_MANIFEST="$HOME/modified" policy admit .#test || { jq .reasons "$HOME/report"; fail "verified time moving back"; }
jq -e '.ok and .tools.browse.status=="admitted"' "$HOME/report"
pass "simulated publication 48h old: a 24h tool moves either way; a 72h side still waits"

# Simulated young standalone npm receipt, isolated to this scenario's HOME.
jq 'first(.[] | select(.source=="npm")) | .releaseDate=(now-60|todate) | .admitted=(now|todate) | {(.url):.}' /src/nix/policy/ledger.json >"$HOME/ledger"
jq --arg ledger "$HOME/ledger" --slurpfile records "$HOME/ledger" '
  ($records[0][]) as $r | .admissionLedger=$ledger |
  .tools={fast:{minAgeHours:0,floors:{test:"0"},version:$r.version,provenance:($r+{hash:$r.integrity})}}' "$OFFICE_MANIFEST" >"$HOME/modified"
OFFICE_MANIFEST="$HOME/modified" policy check || { cat "$HOME/report"; fail "young screened package"; }
sed -i 's/"allowed"/"blocked"/' "$HOME/ledger"
reject "invalid ledger entry" check
echo '{}' >"$HOME/ledger"
reject "missing ledger entry" check
pass "simulated npm receipt: zero still requires exact Socket Firewall coverage"
