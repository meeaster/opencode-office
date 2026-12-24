# Real publisher, signatures and ZIPs: first the held stock release, then the
# newest one Amazon signed at least 72 hours ago.
mkdir config
cd config
cp -R /src/{flake.nix,flake.lock,nix,packages} .
sed -i '/^      overlays.default/i\
      officeSelections.personal = self.lib.toolSelection { inputs = { inherit self; }; modules = [ ./nix/template/office.nix ./selection.nix ]; };\
      homeConfigurations.controller = self.lib.mkOffice { inputs = { inherit self; }; modules = [ ./nix/template/office.nix ]; };\
      homeConfigurations.personal = self.lib.mkOffice { inputs = { inherit self; }; modules = [ ./nix/template/office.nix ./selection.nix ]; };' flake.nix
cat >selection.nix <<'NIX'
{ ... }: {
  office.aws.enable = true;
  office.toolsLock = ./tools.lock.json;
  office.tools.aws-cli = { source = "upstream"; hold = "2.40.4"; };
}
NIX
git init -q; commit selection
helper=$(nix build --no-update-lock-file --no-link --print-out-paths /src#checks.x86_64-linux.empty)/home-path/bin/office
export OFFICE_MANIFEST="$HOME/controller"
nix eval --offline --no-update-lock-file --json .#homeConfigurations.controller.config.office.manifest >"$OFFICE_MANIFEST"
nix eval --offline --no-update-lock-file --json .#officeSelections.personal >"$HOME/selection"
OFFICE_MANIFEST="$HOME/selection" "$helper" update --lock >tools.lock.json
commit lock
admit() {
  "$helper" policy admit .#personal --json "$@" >"/out/$1.json" || { jq .reasons "/out/$1.json"; fail "AWS admission"; }
  jq -e '.ok and .tools["aws-cli"].status=="held" and
    any(.paths[]; .evidence.kind=="upstream-publication" and (.evidence.metadata|endswith(".zip.sig"))) and
    any(.paths[]; (.classes|index("staged")) and (.path|endswith(".zip")))' "/out/$1.json"
}
admit --verify-metadata
admit --offline
# Warm only the signed nixpkgs build prerequisites before the offline build.
nix build --no-link --impure --expr '
  let p = (builtins.getFlake "git+file:///src").inputs.nixpkgs.legacyPackages.x86_64-linux;
      aws = import /src/nix/modules/aws/cli.nix { pkgs = p; };
  in p.runCommand "aws-build-prerequisites" {
    inherit (aws) buildInputs;
    nativeBuildInputs = aws.nativeBuildInputs ++ [ p.makeWrapper p.mandoc p.less ];
  } "touch $out"'
gen=$(nix build --offline --no-link --print-out-paths .#homeConfigurations.personal.activationPackage)
export AWS_EC2_METADATA_DISABLED=true AWS_PAGER=""
"$gen/home-path/bin/aws" --version | grep -F 'aws-cli/2.40.4 '
"$gen/home-path/bin/aws" help >/out/aws-help
test -s /out/aws-help
OFFICE_MANIFEST="$HOME/selection" "$helper" update --lock | cmp tools.lock.json -
pass "AWS CLI: held release, signature, offline admission, version/help and repeatable lock"

sed -i 's/ hold = "2.40.4";//' selection.nix
nix eval --offline --no-update-lock-file --json .#officeSelections.personal >"$HOME/selection"
OFFICE_MANIFEST="$HOME/selection" "$helper" update --lock >"$HOME/newest.json"
version=$(jq -er '.tools["aws-cli"].version' "$HOME/newest.json")
test "$version" != 2.40.4
cp "$HOME/newest.json" tools.lock.json
commit newest
"$helper" policy admit .#personal --json >/out/newest.json || { jq .reasons /out/newest.json; fail "newest AWS admission"; }
gen=$(nix build --no-link --print-out-paths .#homeConfigurations.personal.activationPackage)
"$gen/home-path/bin/aws" --version | tee /out/aws-version | grep -F "aws-cli/$version "
"$gen/home-path/bin/aws" help >/out/aws-newest-help
test -s /out/aws-newest-help
cp tools.lock.json /out/aws-tools.lock.json
pass "AWS CLI $version: signature, admission, build, version and help"

# The installed release with its .sig withdrawn or replaced, by the applied manifest.
export OFFICE_MANIFEST="$gen/home-files/.local/share/office/current.json"
"$gen/home-path/bin/office" policy check --json >/out/aws-check.json || { jq .reasons /out/aws-check.json; fail "installed policy check"; }
gpg=$(nix build --no-link --print-out-paths --impure --expr '(builtins.getFlake "git+file:///src").inputs.nixpkgs.legacyPackages.x86_64-linux.gnupg.out')
cat >"$HOME/signature.ts" <<'TS'
const live = globalThis.fetch
globalThis.fetch = async (url, options) => {
  if (!url.endsWith(".zip.sig")) return live(url, options)
  const status = process.env.SIG_STATUS
  if (status === "young") {
    const real = await live(url, options)
    const fresh = new Response(await real.bytes(), { headers: { "last-modified": new Date().toUTCString() } })
    return Object.defineProperty(fresh, "url", { value: url })
  }
  const response = status ? new Response(null, { status: Number(status) }) : new Response("replaced")
  return Object.defineProperty(response, "url", { value: url })
}
TS
young() { SIG_STATUS=young withdrawn "$@"; }
withdrawn() { PATH="$gpg/bin:$PATH" bun --no-install --preload "$HOME/signature.ts" /src/nix/helper/main.ts policy admit .#personal --json "$@"; }
for status in 403 404 ""; do
  SIG_STATUS=$status withdrawn >/out/withdrawn.json 2>withdrawn.log || { jq .reasons /out/withdrawn.json; fail "installed release blocked"; }
  grep -F "keeping the installed release" withdrawn.log
done
if SIG_STATUS=404 withdrawn --verify-metadata >/out/withdrawn.json; then fail "explicit verification skipped the signature"; fi
rm withdrawn.log
export OFFICE_MANIFEST="$HOME/controller"
for status in 404 ""; do
  if SIG_STATUS=$status withdrawn >/out/withdrawn.json; then fail "new release without its locked signature"; fi
done
pass "installed AWS CLI survives a withdrawn or replaced signature; a new one is refused"
if young >/out/young.json; then fail "admitted a release signed under 72h ago"; fi
jq -e 'any(.reasons[]; startswith("aws-cli ") and contains("younger than 72 hours"))' /out/young.json
pass "admission refuses a non-stock AWS release younger than 72 hours"


# Simulated tags and downloads signed by a throwaway key; real gpg verification.
cd "$HOME"
cp -R /src/nix/helper .
mkdir policy
cp /src/nix/policy/releases.json policy/
gpg=$(nix build --no-link --print-out-paths --impure --expr '(builtins.getFlake "git+file:///src").inputs.nixpkgs.legacyPackages.x86_64-linux.gnupg.out')
export PATH="$gpg/bin:$PATH"
mkdir -m700 signing
export GNUPGHOME=$HOME/signing
gpg --batch --pinentry-mode loopback --passphrase '' --quick-generate-key 'Fixture <fixture@example.invalid>' rsa2048 sign 0
gpg --export --armor >helper/aws/aws.asc
# A second key that signed while valid and has since expired, then revoked.
(
  export GNUPGHOME=$HOME/expiring
  mkdir -m700 "$GNUPGHOME"
  past=(gpg --batch --pinentry-mode loopback --passphrase '' --faked-system-time '20200101T000000!')
  "${past[@]}" --quick-generate-key 'Expiring <expiring@example.invalid>' rsa2048 sign 1d
  echo admitted >expired.zip
  "${past[@]}" --digest-algo SHA512 --detach-sign -o expired.sig expired.zip
  gpg --export --armor >expired.asc
  gpg --with-colons --list-keys | awk -F: '$1 == "fpr" {print $10; exit}' >expired.fpr
  sed 's/^:---/---/' "$GNUPGHOME"/openpgp-revocs.d/*.rev | gpg --batch --import
  gpg --export --armor >revoked.asc
)
fingerprint=$(gpg --with-colons --list-keys | awk -F: '$1 == "fpr" {print $10; exit}')
jq --arg f "$fingerprint" '.fingerprint=$f' helper/aws/binding.json >binding && cp binding helper/aws/binding.json
for version in 2.40.9 2.40.10 2.41.0; do
  echo "$version" >"$version.zip"
  gpg --batch --digest-algo SHA512 --detach-sign -o "$version.sig" "$version.zip"
done
unset GNUPGHOME
mkdir flake
(
  cd flake
  git init -q
  echo '{"version":7,"nodes":{"root":{}},"root":"root"}' >flake.lock
  cat >flake.nix <<'NIX'
{ outputs = _: let
  version = (builtins.fromJSON (builtins.readFile ./tools.lock.json)).tools.aws-cli.version;
  broken = builtins.pathExists ./broken-aws && builtins.readFile ./broken-aws == version;
  # Never the admitted output path, so the run stops after admission.
  # In activation mode this is a real, minimal generation.
  activate = ''
    export PATH=/nix/var/nix/profiles/default/bin
    mkdir -p $out/home-files/.local/share/office
    cp ${./manifest.json} $out/home-files/.local/share/office/current.json
    printf '#!/bin/sh\nmkdir -p "$HOME/.local/share/office"\nln -sfn %s/home-files/.local/share/office/current.json "$HOME/.local/share/office/current.json"\nln -sfn %s "$HOME/profile"\n' $out $out >$out/activate
    chmod +x $out/activate
  '';
  generation = derivation {
    name = "generation"; system = "x86_64-linux"; builder = "/bin/sh";
    args = [ "-c" (if broken then "exit 1" else if builtins.pathExists ./activates then activate else "echo ${version} >$out") ];
  };
in { homeConfigurations.personal = {
  activationPackage = generation;
  config.office.tools.aws-cli.package = generation;
}; }; }
NIX
)
cat >admit <<'SH'
#!/bin/sh
stage=${1%#personal}
# Store copies are read-only.
cp --remove-destination "$stage/tools.lock.json" "$HOME/proposed"
aws=$(jq -r '.tools["aws-cli"].version' "$stage/tools.lock.json")
opencode=$(jq -r .tools.opencode.version "$stage/tools.lock.json")
if test -e "$HOME/pending-aws" && test "$aws" = 2.40.10; then
  echo '{"ok":false,"reasons":["aws-cli: fixture wait"],"tools":{"aws-cli":{"status":"pending","reason":"aws-cli: fixture wait"},"opencode":{"status":"admitted","reason":"fixture"}}}'
  exit 1
fi
if { test -e "$HOME/refuse-aws" || { test -e "$HOME/refuse-both" && test "$opencode" != 2.5.0; }; } && test "$aws" != 2.40.4; then
  echo '{"ok":false,"reasons":["aws-cli: fixture refusal"],"tools":{"aws-cli":{"status":"refused","reason":"fixture refusal"}}}'
  exit 1
fi
out=fixture
if test -e "$stage/activates"; then
  # A candidate that fails to build is still admissible; the trial build finds it.
  out=$(nix build --no-link --print-out-paths "path:$stage#homeConfigurations.personal.activationPackage" 2>/dev/null) || out=fixture
fi
echo '{"ok":true,"paths":[{"path":"profile personal","evidence":{"outPath":"'"$out"'"}}],"tools":{"opencode":{"status":"admitted","reason":"fixture"},"aws-cli":{"status":"admitted","reason":"fixture"}}}'
SH
chmod +x admit
cat >simulate.mjs <<'JS'
import assert from "node:assert/strict"
const home = process.env.HOME
const system = "x86_64-linux"
const { lockText, readPins, select } = await import("./helper/update-tools.ts")
const { discover } = await import("./helper/update-discovery.ts")
const { lockedRequest } = await import("./helper/admission-stage.ts")
const { transaction } = await import("./helper/commands/update.ts")
const recipes = "/src/nix/modules/tools/recipes"
const manifest = await Bun.file("selection").json()
manifest.update = { recipes, system, inputs:{} }
const policy = manifest.policy
const aws = manifest.tools["aws-cli"]
aws.hold = null
const current = readPins("newest.json")["aws-cli"]
current.version = "2.40.4"
current.systems[system].url = current.systems[system].url.replace(/x86_64-[\d.]+\.zip/,"x86_64-2.40.4.zip")
aws.version = current.version
const now = Date.parse("2026-12-23T12:00:00Z")
const hours = {"2.40.9":120,"2.40.10":80,"2.41.0":1}
const url = v => `https://awscli.amazonaws.com/awscli-exe-linux-x86_64-${v}.zip`
const downloads = []
let tamper, date
const live = globalThis.fetch
globalThis.fetch = async (target, options) => {
  if (!target.startsWith("https://awscli.amazonaws.com/")) return live(target, options)
  assert.equal(options.redirect,"error")
  const [,version,suffix] = /x86_64-([\d.]+)\.zip(\.sig)?$/.exec(target)
  let response
  if (!(version in hours)) response = new Response(null,{status:404})
  else if (suffix) response = new Response(await Bun.file(version+".sig").bytes(),
    {headers:{"last-modified":date ?? new Date(now-hours[version]*3600000).toUTCString()}})
  else {
    downloads.push(version)
    const bytes = await Bun.file(version+".zip").text()
    response = new Response(tamper === version ? bytes+"changed" : bytes)
  }
  return Object.defineProperty(response,"url",{value:target})
}
const tags = ["2.42.0","2.41.0","2.41.0rc1","2.40.10","2.40.9","1.99.0"].map(name => ({name}))
const get = async target => { assert.equal(target,"https://api.github.com/repos/aws/aws-cli/tags?per_page=100"); return tags }
const run = (previous = current) => select(manifest,aws,previous,now,get,[])
const plan = await discover(manifest,{},{"aws-cli":current},{},()=>now,get)
const next = plan.candidates["aws-cli"]
assert.equal(next.version,"2.40.10")
assert.match(plan.deferred[0],/2.41.0: younger than 72h/)
assert.deepEqual(downloads,["2.40.10"])
aws.version = next.version
assert.equal(await run(next),next)
aws.minAgeHours = 96
assert.equal(await run(next),next,"never moves to an older version")
aws.version = current.version
assert.equal((await run()).version,"2.40.9")
aws.hold = "2.40.10"
await assert.rejects(run(),/no eligible/)
aws.hold = "2.40.9"
assert.equal((await run()).version,"2.40.9")
aws.hold = null
aws.minAgeHours = null
console.log("PASS: newest release signed long enough ago, young and unpublished skipped, age, holds, no downgrade")

await assert.rejects(run({...current,version:"2.41.0",systems:{[system]:{...current.systems[system],url:url("2.41.0")}}}),
  /applied selection/)
aws.version = "2.41.0"
await assert.rejects(run({...current,version:"2.41.0",systems:{[system]:{...current.systems[system],url:url("2.41.0")}}}),
  /no readable AWS CLI signature for 2.42.0/)
aws.version = current.version
downloads.length = 0
const report = await discover(manifest,{},{"aws-cli":current},{},()=>now,get,false)
assert.equal(report.candidates["aws-cli"].version,"2.40.10")
manifest.policy = {...policy,sources:{...policy.sources,releases:[]}}
await assert.rejects(run(),/unapproved release URL/)
manifest.policy = policy
assert.deepEqual(downloads,[])
console.log("PASS: unreadable signatures are reported; reports and unapproved sources download nothing")

// A checkout whose lock is not the applied selection never moves AWS CLI, even backward.
const outcome = async pins => (await discover(manifest,{},pins,{},()=>now,get)).outcomes["pin aws-cli"]
aws.version = "2.40.9"
assert.match(await outcome({"aws-cli":current}),/^blocked: applied selection differs/)
aws.version = current.version
assert.match(await outcome({}),/^blocked: missing tools.lock.json entry/)
assert.match(await outcome({"aws-cli":{...current,systems:{[system]:{...current.systems[system],url:url("2.40.9")}}}}),/^blocked: invalid/)
console.log("PASS: a mismatched, missing or invalid AWS lock entry blocks the run")

// The pinned key expired after signing: only already admitted bytes pass.
const { stage } = await import("./helper/admission-stage.ts")
const { verifyAwsZip, awsObserver } = await import("./helper/admission-aws.ts")
const { Withdrawn } = await import("./helper/admission-packages.ts")
const sha = async path => new Bun.CryptoHasher("sha256").update(await Bun.file(path).bytes()).digest()
const expired = Buffer.from(await Bun.file("expired.sig").bytes()).toString("base64")
const binding = await Bun.file("helper/aws/binding.json").json()
const keys = await Bun.file("helper/aws/aws.asc").text()
await Bun.write("helper/aws/aws.asc",await Bun.file("expired.asc").text())
await Bun.write("helper/aws/binding.json",JSON.stringify({...binding,fingerprint:(await Bun.file("expired.fpr").text()).trim()}))
// The helper read the binding at import; a new process picks up this key.
await Bun.write("expired.mjs",`
import assert from "node:assert/strict"
const { stage } = await import("./helper/admission-stage.ts")
const { verifyAwsZip } = await import("./helper/admission-aws.ts")
const [path, hex, hash, revoked] = process.argv.slice(2)
const signature = "${expired}"
const request = unchanged => ({url:"https://awscli.amazonaws.com/x",hash,unchanged,recipe:{kind:"aws",id:"aws-cli"},
  pin:{version:"2.40.4",published:"2020-01-01T00:00:00Z",systems:{"x86_64-linux":{signature}}}})
const admit = unchanged => stage({stateDir:"state"},request(unchanged),72,path,[],false)
if (revoked) {
  assert.throws(() => verifyAwsZip(path,signature,hex,true),/verification failed/)
} else {
  await admit(true)
  await assert.rejects(admit(false),/verification failed/)
  const other = new Bun.CryptoHasher("sha256").update(await Bun.file("2.40.9.zip").bytes()).digest("hex")
  assert.throws(() => verifyAwsZip("2.40.9.zip",signature,other,true),/verification failed/)
}
`)
const digest = await sha("expired.zip")
const stored = (await Bun.$`nix-store --add-fixed sha256 expired.zip`.text()).trim()
const args = [stored,digest.toString("hex"),"sha256-"+digest.toString("base64")]
await Bun.$`bun --no-install expired.mjs ${args}`
await Bun.write("helper/aws/aws.asc",await Bun.file("revoked.asc").text())
await Bun.$`bun --no-install expired.mjs ${args} revoked`
await Bun.write("helper/aws/aws.asc",keys)
await Bun.write("helper/aws/binding.json",JSON.stringify(binding))
console.log("PASS: an expired key keeps the installed release, refuses a new one and never a bad or revoked signature")

// Amazon's date counts only for the locked signature.
const locked = Buffer.from(await Bun.file("2.40.10.sig").bytes()).toString("base64")
const hex = "0".repeat(64)
assert.ok(await awsObserver(url("2.40.10"),hex,"2.40.10",locked)())
await assert.rejects(awsObserver(url("2.40.10"),hex,"2.40.10",expired)(),Withdrawn.is)
await assert.rejects(awsObserver(url("2.42.0"),hex,"2.42.0",locked)(),Withdrawn.is)
assert.notEqual(awsObserver(url("2.40.10"),hex,"2.40.10",locked).identity,awsObserver(url("2.40.10"),hex,"2.40.10",expired).identity)

const recipe = await Bun.file(recipes+"/aws-cli/recipe.json").json()
const request = () => lockedRequest({version:1,tools:{"aws-cli":next}},"aws-cli",{"aws-cli":recipe},system,
  {hash:next.systems[system].hash,url:url(next.version),source:"upstream-release",version:next.version,releaseDate:next.published})
request()
const signature = next.systems[system].signature
delete next.systems[system].signature
assert.throws(request)
next.systems[system].signature = signature

// A second tool keeps updating while AWS CLI is skipped.
const old = (await Bun.file("/src/nix/tests/fixtures/n3/old.json").json()).tools.opencode
const fresh = (await Bun.file("/src/nix/tests/fixtures/n3/new.json").json()).tools.opencode
const file = fresh.systems[system]
const releases = [{tag_name:"v"+fresh.version,draft:false,prerelease:false,published_at:fresh.published,
  assets:[{name:file.url.split("/").pop(),created_at:fresh.published,browser_download_url:file.url,
    digest:"sha256:"+Buffer.from(file.hash.slice(7),"base64").toString("hex")}]}]
const both = {
  name:"personal",stateDir:home+"/state",services:{},lifecycle:{},policy:{...policy,minimumReleaseAgeHours:72,ages:{}},
  update:{mode:"manual",directory:home+"/flake",system,profile:"personal",recipes,inputs:{},flock:"flock",
    path:process.env.PATH,admitCommand:[home+"/admit"],notifyCommand:[]},
  tools:{"aws-cli":aws,opencode:{source:"upstream",recipe:"opencode",version:old.version,floors:{}}},
}
await Bun.write("flake/tools.lock.json",lockText({"aws-cli":current,opencode:old}))
Bun.spawnSync(["git","-C","flake","add","-A"])
Bun.spawnSync(["git","-C","flake","commit","-qm","baseline"])
const feed = async target => target.includes("anomalyco/opencode") ? releases : get(target)
async function attempt() {
  await assert.rejects(transaction(both,home+"/state/updates","apply",feed),/\(build\)/)
  const last = await Bun.file("state/updates/last.json").json()
  const proposed = await Bun.file("proposed").json()
  assert.equal(proposed.tools.opencode.version,fresh.version)
  return {last,aws:last.changes.filter(change => change.startsWith("aws-cli"))}
}
await Bun.$`mkdir -p state/updates`
async function skipped(pattern) {
  const {last,aws} = await attempt()
  assert.match(last.outcomes["pin aws-cli"],pattern)
  assert.match(last.tools["aws-cli"].reason,/skipped:/)
  assert.deepEqual(aws,[])
}
assert.deepEqual((await attempt()).aws,["aws-cli 2.40.4 -> 2.40.10"])
// Admissible alone, refused together with the other update.
await Bun.write("refuse-both","")
await skipped(/^skipped: .*fixture refusal/)
await Bun.file("refuse-both").delete()
// The older release chosen after a pending one is tried like the first.
const broken = async version => {
  await Bun.write("flake/broken-aws",version)
  Bun.spawnSync(["git","-C","flake","add","-A"])
  Bun.spawnSync(["git","-C","flake","commit","-qm","broken "+version])
}
await Bun.write("pending-aws","")
assert.deepEqual((await attempt()).aws,["aws-cli 2.40.4 -> 2.40.9"])
await broken("2.40.9")
await skipped(/^skipped: trial build failed/)
await Bun.file("pending-aws").delete()
tamper = "2.40.10"
await skipped(/^skipped: AWS CLI ZIP signature verification failed/)
tamper = undefined
date = "bad"
await skipped(/^skipped: .*publication date/)
date = undefined
await Bun.write("refuse-aws","")
await skipped(/^skipped: .*fixture refusal/)
await Bun.file("refuse-aws").delete()
await broken("2.40.10")
await skipped(/^skipped: trial build failed/)
console.log("PASS: bad signature, date, admission or build keeps AWS CLI while OpenCode still updates")

// The same trial failure, but with a generation that really activates and is persisted.
const candidate = {...both,machine:{managing:false,claim:home+"/claim"},jobPrograms:{},
  update:{...both.update,mode:"automatic",profilePath:home+"/profile",keepGenerations:5,commit:true,preflightCommand:[]}}
const applied = version => JSON.stringify({...candidate,tools:{
  "aws-cli":{source:"upstream",recipe:"aws-cli",version:"2.40.4",bins:{},floors:{}},
  opencode:{source:"upstream",recipe:"opencode",version,bins:{},floors:{}}}})
await Bun.write("flake/manifest.json",applied(old.version))
await Bun.write("flake/activates","")
await Bun.write("flake/tools.lock.json",lockText({"aws-cli":current,opencode:old}))
await Bun.write("flake/broken-aws","2.40.10")
const commit = async message => {
  await Bun.$`git -C flake add -A`
  await Bun.$`git -C flake commit -qm ${message}`
}
await commit("activating baseline")
const previous = (await Bun.$`nix build --no-link --print-out-paths path:${home}/flake#homeConfigurations.personal.activationPackage`.text()).trim()
await Bun.$`${previous}/activate`
await Bun.write("flake/manifest.json",applied(fresh.version))
await commit("candidate manifest")
await transaction(candidate,home+"/state/updates","apply",feed)
const done = await Bun.file("state/updates/last.json").json()
assert.equal(done.status,"updated")
assert.match(done.outcomes["pin aws-cli"],/^skipped: trial build failed/)
const saved = JSON.parse(await Bun.$`git -C flake show HEAD:tools.lock.json`.text())
assert.equal(saved.tools.opencode.version,fresh.version)
assert.equal(saved.tools["aws-cli"].version,"2.40.4")
const active = await Bun.file(home+"/.local/share/office/current.json").json()
assert.equal(active.tools.opencode.version,fresh.version)
console.log("PASS: with AWS CLI failing, the other update activates and its lock entry is committed")
JS
bun --no-install simulate.mjs
pass "simulated AWS releases"
