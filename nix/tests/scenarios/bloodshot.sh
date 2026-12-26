owner
# Only the two Anomaly releases and their source snapshots in this disposable
# profile are new. Their primary overrides don't cover the source archives.
sed -i '2i\
  office.skills.enable = true;\
  office.policy.ownerRepositories = [ "file:///src" ];\
  office.policy.minimumReleaseAgeHours = 0;\
  office.bloodshot.enable = true; office.bloodshot.wslGpu = true;\
  office.tools.blood.minAgeHours = 0;\
  office.tools.bloodshot.minAgeHours = 0;' office.nix
commit enabled
admit_film() {
  nix eval --offline --no-update-lock-file --json .#homeConfigurations.personal.config.office.manifest > "$HOME/controller"
  jq -e '(.tools | keys | all(. == "blood" or . == "bloodshot")) and
    .tools.blood.version == "0.0.23" and .tools.blood.minAgeHours == 0' "$HOME/controller"
  OFFICE_MANIFEST="$HOME/controller" bun /src/nix/helper/main.ts policy admit .#personal --json >/out/bloodshot.json ||
    { jq .reasons /out/bloodshot.json; fail admission; }
}
admit_film
activate
skill="$HOME/office/.agents/skills/bloodshot"
lang="$HOME/office/.agents/skills/blood"
grep -qx 'name: blood' "$lang/SKILL.md"
test -s "$lang/references/language.md"
grep -qx 'name: bloodshot' "$skill/SKILL.md"
test -s "$skill/references/first-film.md"
test -s "$skill/examples/copper_relay.blood"
grep -Fq 'https://github.com/anomalyco/bloodshot/blob/v0.1.1/docs/setup.md' "$skill/references/first-film.md"
blood --version | grep -F '0.0.23'
blood-0.0.23 --version | grep -F '0.0.23'
bloodshot-new "$HOME/test-film"
echo keep > "$HOME/test-film"/film.blood
if bloodshot-new "$HOME/test-film"; then fail "overwrote workspace"; fi
(
  cd "$HOME/test-film"
  test -x scripts/bloodshot && test -x skills/bloodshot/scripts/shot
  grep -q AllowUnderlyingNoncompliantAdapter src/linux/compute.c
  grep -q AllowUnderlyingNoncompliantAdapter pkg/ui/linux/wgpu_linux.c
  grep -Fq 'bloodshot-run celadon --stills' "$skill/SKILL.md"
  bloodshot-run celadon --help | grep -F -- '--stills'
  test -w src/examples/flagship
  test -s pkg/abi/package.blood
  "$skill/scripts/shot" cue f90 --fps 60 --deg 180 --taps 8 --step 18 | jq -e '.frame == 90 and .time_ns == 1500000000'
  test -x target/bloodshot-shot
)
bloodshot --version | grep -F '0.1.1'
bloodshot --help | grep -i bloodshot
sed -i '/office.tools.bloodshot.minAgeHours/d;s/office.bloodshot.enable = true;.*/office.blood.enable = true;/' office.nix
commit standalone
admit_film
activate
blood --version | grep -F '0.0.23'
test -s "$lang/SKILL.md"
test ! -L "$skill"
if command -v bloodshot-run || command -v bloodshot || command -v bloodshot-new; then fail 'Bloodshot still installed'; fi
sed -i '/office.blood.enable/d; /office.tools.blood.minAgeHours/d' office.nix
commit disabled
activate
if command -v bloodshot; then fail "Bloodshot still installed"; fi
test ! -L "$skill" && test ! -L "$lang" || fail 'skill left behind'
if command -v blood || command -v bloodshot-new; then fail 'tool left behind'; fi
grep -qx keep "$HOME/test-film"/film.blood
pass "Bloodshot admission, signed CLI, activation and withdrawal"
