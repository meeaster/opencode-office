import { age } from "./admission-packages.ts"

export interface Images {
  policy: { minimumReleaseAgeHours: number; sources: { registries: Array<string> } }
  imageLedger?: Record<string, { releaseDate: string; metadata: string }>
}

export function admitImage(m: Images, image: string, now = Date.now()) {
  if (!/^[a-z0-9.-]+(?::\d+)?\/[a-z0-9._/-]+(?::[\w.-]+)?@sha256:[a-f0-9]{64}$/.test(image)) {
    throw new Error("blocked: Compose requires a registry and immutable image digest")
  }
  const registry = image.split("/")[0]
  const record = m.imageLedger?.[image]
  if ((!registry.includes(".") && !registry.includes(":") && registry !== "localhost") ||
      !m.policy.sources.registries.includes(registry) || !record || new URL(record.metadata).protocol !== "https:") {
    throw new Error("blocked: unadmitted Compose registry or image digest")
  }
  age(record.releaseDate, m.policy.minimumReleaseAgeHours, now)
  return record
}
