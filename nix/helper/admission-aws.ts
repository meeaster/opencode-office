import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import binding from "./aws/binding.json"

const digest = (data: Uint8Array | string) => createHash("sha256").update(data).digest("hex")

async function request(target: string, method: "HEAD" | "GET") {
  const response = await fetch(target, { method, redirect: "error", signal: AbortSignal.timeout(30_000) })
  if (response.status !== 200 || response.redirected || response.url !== target) {
    throw new Error("AWS CLI endpoint mismatch")
  }
  return response
}

// The reviewed binding pairs a previously verified ZIP with its exact
// detached signature. A new object, key or signature needs a new observation.
export function awsObserver(url: string, hex: string, version: string) {
  if (version !== binding.version || url !== binding.url || hex !== binding.sha256 ||
      url !== `https://awscli.amazonaws.com/awscli-exe-linux-x86_64-${version}.zip` ||
      digest(readFileSync(join(import.meta.dir, "aws/aws.sig"))) !== binding.signature) {
    throw new Error("declared-unverified: unreviewed AWS CLI distribution")
  }
  return Object.assign(async () => {
    const { headers } = await request(url, "HEAD")
    if (headers.get("x-amz-version-id") !== binding.objectVersion || headers.get("content-length") !== String(binding.size)) {
      throw new Error("AWS CLI object mismatch")
    }
    const signature = await request(url + ".sig", "GET")
    if (digest(new Uint8Array(await signature.arrayBuffer())) !== binding.signature) {
      throw new Error("AWS CLI signature mismatch")
    }
    return signature.headers.get("last-modified") ?? undefined
  }, { metadata: url + ".sig", identity: digest(JSON.stringify(binding)) })
}
