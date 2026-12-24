# Simulated publisher responses, screened receipt and inert staged bytes.
# Exercise the actual profile evaluator and gate; never build the fixture payloads.
mkdir candidate
cd candidate
cp -R /src/{flake.nix,flake.lock,nix,packages} .
sed -i '/^      overlays.default/i\
      homeConfigurations.personal = self.lib.mkOffice { inputs = { inherit self; }; modules = [ ./nix/template/office.nix ./test.nix ]; };' flake.nix
cat >test.nix <<'NIX'
{ ... }: {
  office.toolsLock = ./tools.lock.json;
  office.catalog = [ "node" "twg" ];
  office.tools.node.source = "upstream";
  office.tools.twg.source = "upstream";
}
NIX
cat >"$HOME/seed.ts" <<'TS'
import { createHash } from "node:crypto"
import { execFileSync } from "node:child_process"
import { packageReceipt } from "/src/nix/helper/admission-stage.ts"
const tools = {}
const published = "2026-01-02T00:00:00.000Z"
for (const [id, version, algo] of [["node","26.15.1","sha256"],["twg","1.6.1","sha512"]]) {
  const bytes = `inert fixture for ${id}`
  const hash = algo+"-"+createHash(algo).update(bytes).digest("base64")
  const file = process.env.HOME+"/source"
  await Bun.write(file,bytes)
  const path = execFileSync("nix-store",["--add-fixed",algo,file],{encoding:"utf8"}).trim()
  await Bun.write(process.env.HOME+"/"+id+".path",path)
  const name = "@atlassian/twg-cli-linux-x64"
  const url = id==="node" ? `https://nodejs.org/dist/v${version}/node-v${version}-linux-x64.tar.xz` :
    `https://registry.npmjs.org/${name}/-/twg-cli-linux-x64-${version}.tgz`
  const target={url,hash}
  tools[id]={version,published,systems:{"x86_64-linux":target}}
  if (id==="twg") {
    target.executableHash="c".repeat(64)
    const receipt=packageReceipt(process.env.HOME+"/state",url,hash)
    await Bun.write(receipt,JSON.stringify({[url]:{
      source:"npm",url,name,version,integrity:hash,releaseDate:published,sfw:"1.16.0",admitted:"2026-02-01T00:00:00Z",
      verdict:"allowed",executableHash:target.executableHash,checksumDate:published,
    }}))
  }
}
await Bun.write("tools.lock.json",JSON.stringify({version:1,tools}))
TS
bun "$HOME/seed.ts"
git init -q; commit fixture
export OFFICE_MANIFEST="$HOME/applied"
nix eval --offline --no-update-lock-file --json .#homeConfigurations.personal.config.office.manifest |
  jq '.stateDir="/home/dev/state"' >"$OFFICE_MANIFEST"
cat >"$HOME/metadata.ts" <<'TS'
const { tools,gitEvidence } = await Bun.file(process.env.OFFICE_MANIFEST).json()
globalThis.fetch = async url => {
  for (const [key,event] of Object.entries(gitEvidence)) {
    const rev=key.slice(-40)
    if (url===event.metadata) {
      const full_name=key.slice(7,-41)
      return Response.json({base:{repo:{full_name}},repository:{full_name},head_sha:rev,merge_commit_sha:rev,
        created_at:event.time,merged_at:event.time})
    }
    if (url.endsWith(`...${rev}?per_page=1`)) return Response.json({status:"identical",merge_base_commit:{sha:rev}})
  }
  const fault = process.env.FAULT
  if (fault==="offline") throw Error("unexpected online metadata")
  if (fault==="outage" || (fault==="twg-outage" && url.includes("atlassian.com"))) return new Response(null,{status:503})
  const headers={"last-modified":"Fri, 02 Jan 2026 00:00:00 GMT"}
  if (url.endsWith("/index.json")) return Response.json([{version:"v26.15.1",date:"2026-01-01",files:["linux-x64"]}])
  if (url.endsWith("/SHASUMS256.txt")) {
    const hash = Buffer.from(tools.node.provenance.hash.slice(7),"base64").toString("hex")
    return new Response(`${fault==="node"?"a".repeat(64):hash}  node-v26.15.1-linux-x64.tar.xz`,{headers})
  }
  if (url.endsWith("/SHA256SUMS-v1.6.1")) {
    return new Response(`${(fault==="twg"?"a":"c").repeat(64)}  twg-linux-x64-v1.6.1`,{headers})
  }
  throw Error("unexpected request: "+url)
}
TS
admit() {
  local fault=$1; shift
  FAULT="$fault" bun --no-install --preload "$HOME/metadata.ts" /src/nix/helper/main.ts policy admit .#personal --json "$@" >"$HOME/report"
}
accept() { admit "$@" || { jq .reasons "$HOME/report"; fail "admission $*"; }; }
reject() {
  local reason=$1; shift
  if admit "$@"; then fail "accepted $reason"; fi
  jq -e --arg reason "$reason" 'any(.reasons[]; contains($reason))' "$HOME/report" || { jq .reasons "$HOME/report"; fail "$reason"; }
}
accept healthy
bun --no-install /src/nix/helper/main.ts policy check --json | jq -e '.ok and any(.paths[]; .path|startswith("node "))'
sed -i '2i\  home.file."unrelated".text = "changed";' test.nix
commit unrelated
accept outage
accept offline --offline
reject 'HTTP 503' outage --verify-metadata
reject 'twg: publisher metadata: HTTP 503' twg-outage --verify-metadata
accept offline --offline
jq '.tools.node.version="26.0.0" | .tools.twg.version="1.6.0"' "$OFFICE_MANIFEST" >"$HOME/changed"
OFFICE_MANIFEST="$HOME/changed" reject 'HTTP 503' outage
jq '.tools.twg.version="1.6.0"' "$OFFICE_MANIFEST" >"$HOME/changed"
OFFICE_MANIFEST="$HOME/changed" reject 'twg: publisher metadata: HTTP 503' outage
pass "only unchanged warm payloads survive temporary publisher outage, including after forced verification fails"
pub=$(echo "$HOME"/state/admission/publications/*)
receipt=$(echo "$HOME"/state/admission/npm/*)
mv "$pub" "$HOME/pub"
reject "missing distribution publication" outage
mv "$HOME/pub" "$pub"
mv "$receipt" "$HOME/npm"
reject "twg: publisher metadata: HTTP 503" outage
mv "$HOME/npm" "$receipt"
jq 'map_values(.checksumDate="2099-01-01T00:00:00Z")' "$receipt" >"$HOME/young"
cp "$receipt" "$HOME/receipt"
cp "$HOME/young" "$receipt"
reject "future time" outage
cp "$HOME/receipt" "$receipt"
reject "TWG publisher checksum mismatch" twg
if bun --no-install /src/nix/helper/main.ts policy check --json >"$HOME/runtime"; then fail "conflict at runtime"; fi
jq -e 'any(.reasons[]; contains("conflicting TWG publication evidence"))' "$HOME/runtime"
reject "conflicting TWG publication evidence" outage
reject "conflicting TWG publication evidence" offline --offline
accept healthy
reject "distribution URL or hash mismatch" node
reject "conflicting publication evidence" outage
reject "conflicting publication evidence" offline --offline
accept healthy
pass "missing, young or conflicting evidence fails closed during outage and offline replay"
nix-store --delete "$(cat "$HOME/node.path")" "$(cat "$HOME/twg.path")"
reject "missing offline tool payload" outage
jq -e '.tools.twg.reason|contains("HTTP 503")' "$HOME/report"
pass "a cached publication cannot authorize cold acquisition during publisher outage"
