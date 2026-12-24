# LIVE, one request: boot.sh lets no saved copy answer this scenario. A pinned
# release is read through the updater's own code, so a change in GitHub's
# response format fails here rather than a day later.
cat >live.ts <<'TS'
import assert from "node:assert/strict"
import { assetEvidence } from "/src/nix/helper/admission-authority.ts"
const releases = await Bun.file("/src/nix/policy/releases.json").json()
const [url, pin] = Object.entries<any>(releases).find(([url]) => url.includes("/anomalyco/opencode/releases/"))!
assert.equal((await assetEvidence(url, pin.metadata, pin.hash, pin.releaseDate)).time, pin.releaseDate)
TS
bun --no-install live.ts
pass "live GitHub API: the pinned OpenCode release still matches its publisher"
