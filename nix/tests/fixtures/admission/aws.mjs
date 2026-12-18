import assert from "node:assert/strict"
import { mkdtempSync, rmSync, readFileSync } from "node:fs"
import { observer } from "../../../helper/admission-observer.ts"
import { eligible, Pending } from "../../../helper/admission-git.ts"
import pin from "../../../helper/aws/binding.json"

import { publicationAge, refreshPublication } from "../../../helper/admission-publication.ts"

const { url, version, sha256 } = pin
const sig = readFileSync("/src/nix/helper/aws/aws.sig")
const confirm = observer(url, sha256, version)
assert.throws(() => observer(url.replace("x86_64", "aarch64"), sha256, version))
assert.throws(() => observer(url, sha256, "2.40.3"))
assert.throws(() => observer(url, "0".repeat(64), version))
const calls = []
let mode, modified
globalThis.fetch = async (target, options) => {
  assert.equal(options.redirect, "error")
  calls.push([target, options.method])
  assert.ok(target === url && options.method === "HEAD" || target === url + ".sig" && options.method === "GET")
  const response = new Response(target === url ? null : mode === "signature" ? sig.slice(1) : sig, {
    status: mode === "redirect" ? 302 : 200,
    headers: { "content-length": String(pin.size), "x-amz-version-id": mode === "object" ? "changed" : pin.objectVersion },
  })
  if (target !== url && modified) { response.headers.set("last-modified", modified) }
  return Object.defineProperty(response, "url", { value: target })
}
await confirm()
assert.deepEqual(calls, [[url,"HEAD"],[url+".sig","GET"]])
for (mode of ["signature", "object", "redirect"]) { await assert.rejects(confirm, /AWS CLI/) }
const state = mkdtempSync("aws-state-")
const authority = { metadata: confirm.metadata, confirm }
const key = url + "#sha256=" + sha256 + "&binding=" + confirm.identity
try {
  mode = "valid"
  await refreshPublication(state, key, authority)
  const check = now => publicationAge(state, key, authority, 72, now)
  assert.equal(check(Date.now()), undefined)
  modified = "Mon, 16 Nov 2026 20:10:47 GMT"
  await refreshPublication(state, key, authority)
  const boundary = Date.parse(modified) + 72 * 3_600_000
  assert.throws(() => check(boundary - 1), /younger/)
  assert.equal(check(boundary).metadata, url + ".sig")
  for (modified of [undefined, "bad date"]) {
    await assert.rejects(refreshPublication(state, key, authority), /publication date/)
    assert.throws(() => check(boundary), /conflicting/)
  }
} finally {
  rmSync(state, { recursive: true, force: true })
}
const record = { kind: "first-seen", metadata: url, time: "2026-12-17T00:00:00Z" }
for (const hours of [72, 96]) {
  const boundary = Date.parse(record.time) + hours * 3_600_000
  assert.throws(() => eligible(record, hours, boundary - 1), Pending)
  assert.equal(eligible(record, hours, boundary), record)
}
process.stdout.write("PASS: simulated AWS metadata, no body request, changed signature/object/platform/version/hash and early ages refused\n")
