import { awsObserver } from "./admission-aws.ts"
import { amdObserver } from "./admission-amd.ts"
import { metadata } from "./admission-packages.ts"
import { distributionObserver } from "./distributions.ts"

// Resolve the verifier even for a cached observation.
export function observer(url: string, hex: string, version: string, signature?: string): (() => Promise<void | string>) & { metadata?: string; identity?: string; distribution?: boolean } {
  const publisher = distributionObserver(url, hex, version)
  if (publisher) { return publisher }
  if (url.startsWith("https://awscli.amazonaws.com/")) { return awsObserver(url, hex, version, signature) }
  if (url.startsWith("https://repo.radeon.com/rocm/apt/")) {
    return amdObserver(url, hex)
  }
  if (url.startsWith("https://static.rust-lang.org/dist/")) {
    return async () => {
      const checksum = await metadata(url + ".sha256")
      if (checksum.split(/\s/)[0] !== hex) { throw new Error("upstream checksum mismatch") }
    }
  }
  if (url.startsWith(`https://anoma.ly/release/browse/files/${hex}/`)) {
    return async () => {
      const result = await fetch(url, { method: "HEAD", redirect: "error", signal: AbortSignal.timeout(30_000) })
      if (!result.ok) { throw new Error("content-addressed URL not confirmed") }
    }
  }
  throw new Error("declared-unverified: no approved source checksum verifier")
}
