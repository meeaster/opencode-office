import { eligible, observations, observeExact } from "./admission-git.ts"
import { parse, string } from "./admission-json.ts"
import { metadata } from "./admission-packages.ts"
import { imageAuthority, publicationAge, refreshPublication } from "./admission-publication.ts"

export interface Images {
  stateDir: string
  policy: { minimumReleaseAgeHours: number; sources: { registries: Array<string> } }
  imageLedger?: Record<string, { releaseDate: string; metadata: string }>
}

function identity(m: Images, image: string) {
  const match = /^([a-z0-9.-]+(?::\d+)?)\/([a-z0-9_-][a-z0-9._-]*(?:\/[a-z0-9_-][a-z0-9._-]*)*)(?::[\w.-]+)?@(sha256:[a-f0-9]{64})$/.exec(image)
  if (!match) { throw new Error("blocked: Compose requires a registry and immutable image digest") }
  const [, registry, name, digest] = match
  const record = m.imageLedger?.[image]
  if ((!registry.includes(".") && !registry.includes(":") && registry !== "localhost") ||
      !m.policy.sources.registries.includes(registry) || !record || new URL(record.metadata).protocol !== "https:") {
    throw new Error("blocked: unadmitted Compose registry or image digest")
  }
  const host = registry === "docker.io" ? "registry-1.docker.io" : registry
  return { registry, name, digest, url: `https://${host}/v2/${name}/manifests/${digest}` }
}

export async function observeImage(m: Images, image: string, verify: boolean) {
  const { registry, name, digest, url } = identity(m, image)
  if (verify || observations(m.stateDir)[image]?.metadata !== url) {
    const auth = registry === "ghcr.io" ? "https://ghcr.io/token?service=ghcr.io" :
      registry === "docker.io" ? "https://auth.docker.io/token?service=registry.docker.io" : null
    const headers = new Headers({ accept: "application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json" })
    if (auth) {
      const token = string(parse(await metadata(`${auth}&scope=repository:${name}:pull`)).token)
      headers.set("authorization", `Bearer ${token}`)
    }
    const result = await fetch(url, { method: "HEAD", headers, redirect: "error", signal: AbortSignal.timeout(30_000) })
    if (!result.ok || result.headers.get("docker-content-digest") !== digest) {
      throw new Error(`registry did not confirm exact digest: HTTP ${result.status}`)
    }
    observeExact(m.stateDir, image, url)
  }
  const authority = imageAuthority(image, name, digest)
  if (authority) { await refreshPublication(m.stateDir, image, authority) }
  return admitImage(m, image)
}

export function admitImage(m: Images, image: string, now = Date.now()) {
  const { url, name, digest } = identity(m, image)
  const evidence = observations(m.stateDir)[image]
  if (evidence?.metadata !== url) { throw new Error("declared-unverified: missing registry digest observation") }
  const authority = imageAuthority(image, name, digest)
  const published = authority && publicationAge(m.stateDir, image, authority, m.policy.minimumReleaseAgeHours, now)
  if (published) { return published }
  return eligible(evidence, m.policy.minimumReleaseAgeHours, now)
}
