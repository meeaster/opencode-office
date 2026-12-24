import { createHash } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import stock from "./aws/binding.json"
import releases from "../policy/releases.json"
import { Withdrawn, fetchMetadata } from "./admission-packages.ts"

const digest = (data: Uint8Array | string) => createHash("sha256").update(data).digest("hex")
const policy = join(import.meta.dir, "aws")
export const awsFeed = "https://awscli.amazonaws.com/"
export const awsAsset = awsFeed + "awscli-exe-linux-x86_64-{version}.zip"
const stable = /^2\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/

// The fixed ZIP of the stock package. Keep its record byte-for-byte compatible
// with previously saved first observations.
function stockZip() {
  const release = Object.values(releases).find(r => r.version === stock.version && r.url === stock.url)
  const signature = join(policy, "aws.sig")
  const hash = "sha256-" + Buffer.from(stock.sha256, "hex").toString("base64")
  if (!release || stock.url !== awsAsset.replace("{version}", stock.version) || release.metadata !== stock.url + ".sig" ||
      release.source !== "upstream-release" || release.hash !== hash || digest(readFileSync(signature)) !== stock.signature) {
    throw new Error("declared-unverified: invalid AWS CLI binding")
  }
  return release
}

// expired accepts a good signature by the pinned key after that key's expiry, for
// bytes already admitted. A bad or revoked signature never passes.
export function verifyAwsZip(file: string, signature: string, hex: string, expired = false) {
  const dir = mkdtempSync(join(tmpdir(), "aws-signature-"))
  try {
    const path = join(dir, "aws.sig")
    writeFileSync(path, Buffer.from(signature, "base64"))
    const result = Bun.spawnSync(["bash", join(policy, "verify.sh"), file, path, join(policy, "aws.asc"), stock.fingerprint, hex, ...expired ? ["expired-key"] : []],
      { env: { ...process.env, PATH: join(import.meta.dir, "../gnupg/bin") + ":" + process.env.PATH }, timeout: 120_000 })
    if (!result.success) { throw new Error("AWS CLI ZIP signature verification failed") }
  } finally { rmSync(dir, { recursive: true, force: true }) }
}

const gone = (status: number) => status === 403 || status === 404

async function request(target: string, method: "HEAD" | "GET") {
  const response = await fetch(target, { method, redirect: "error", signal: AbortSignal.timeout(30_000) })
  if (target.endsWith(".sig") && gone(response.status)) { throw new Withdrawn("AWS CLI signature is no longer published") }
  if (response.status !== 200 || response.redirected || response.url !== target) {
    throw new Error("AWS CLI endpoint mismatch")
  }
  return response
}

// Undefined means Amazon has not published a signature for this version.
async function signatureResponse(url: string) {
  const target = url + ".sig"
  const response = await fetchMetadata(target)
  if (gone(response.status)) { return }
  if (response.status !== 200 || response.redirected || response.url !== target) {
    throw new Error("AWS CLI endpoint mismatch")
  }
  return response
}

export function awsObserver(url: string, hex: string, version: string, signature?: string) {
  if (!stable.test(version) || url !== awsAsset.replace("{version}", version)) {
    throw new Error("declared-unverified: unreviewed AWS CLI distribution")
  }
  if (version !== stock.version) {
    if (!signature) { throw new Error("declared-unverified: missing locked AWS CLI signature") }
    // The publication time counts only for the locked signature. Staging verifies the bytes.
    return Object.assign(async () => {
      const response = await signatureResponse(url)
      if (!response) { throw new Withdrawn("AWS CLI signature is no longer published") }
      if (Buffer.from(await response.arrayBuffer()).toString("base64") !== signature) {
        throw new Withdrawn("AWS CLI signature differs from the locked one")
      }
      return response.headers.get("last-modified") ?? undefined
    }, { metadata: url + ".sig", identity: digest(signature), distribution: true })
  }
  const release = stockZip()
  if (hex !== stock.sha256) { throw new Error("declared-unverified: unreviewed AWS CLI distribution") }
  return Object.assign(async () => {
    const { headers } = await request(release.url, "HEAD")
    if (headers.get("x-amz-version-id") !== stock.objectVersion || headers.get("content-length") !== String(stock.size)) {
      throw new Error("AWS CLI object mismatch")
    }
    const signature = await request(url + ".sig", "GET")
    if (digest(new Uint8Array(await signature.arrayBuffer())) !== stock.signature) {
      throw new Error("AWS CLI signature mismatch")
    }
    return signature.headers.get("last-modified") ?? undefined
  }, { metadata: url + ".sig", identity: digest(JSON.stringify(stock)) })
}

export async function awsRelease(version: string) {
  const url = awsAsset.replace("{version}", version)
  const response = await signatureResponse(url)
  if (!response) { return }
  const modified = response.headers.get("last-modified")
  if (!modified || !Number.isFinite(Date.parse(modified)) || new Date(modified).toUTCString() !== modified) {
    throw new Error("missing or invalid AWS CLI signature publication date")
  }
  const signature = Buffer.from(await response.arrayBuffer()).toString("base64")
  // Admission holds a lock to the collection's own record of a release it lists.
  const known = Object.values(releases).find(r => r.url === url)?.releaseDate
  const published = known ?? new Date(modified).toISOString().replace(".000Z", "Z")
  return { url, signature, published, time: Date.parse(modified) }
}

// Download only the release being selected, and lock its hash only once the
// pinned key's signature matches.
export async function awsArchive(url: string, signature: string) {
  const dir = mkdtempSync(join(tmpdir(), "aws-archive-"))
  try {
    const file = join(dir, "source")
    const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(600_000) })
    if (response.status !== 200 || response.url !== url) { throw new Error("AWS CLI endpoint mismatch") }
    await Bun.write(file, response)
    const sha256 = createHash("sha256").update(readFileSync(file))
    const hex = sha256.digest("hex")
    verifyAwsZip(file, signature, hex)
    return "sha256-" + Buffer.from(hex, "hex").toString("base64")
  } finally { rmSync(dir, { recursive: true, force: true }) }
}
