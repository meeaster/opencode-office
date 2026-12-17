import { acquisitions } from "./compose.ts"
import type { Project } from "./compose.ts"

interface Pin {
  source: string
  version: string
  releaseDate?: string
  hash?: string
  sha256?: string
  url?: string
  dependencies?: Array<Pin>
}

interface Admission {
  compose?: Project
  workspace?: Record<"repos" | "references", Record<string, { url?: string }>>
  executor?: { catalogApps: Array<string>; apps: Record<string, { source: string }> }
  policy: { minimumReleaseAgeHours: number; ages: Record<string, number> }
  inputDates: Record<string, number | null>
  acquisitions?: Record<string, Pin>
  tools: Record<string, { floors: Record<string, string>; provenance: Pin; version: string }>
}

const gaps = [
  "flake inputs (Git, tarballs and local sources)",
  "Nix substituters and cached store paths",
  "nixpkgs builds, fetchurl and fetchgit",
  "npm and Cargo fixed-output dependencies, including transitive downloads",
  "outside Nix: upstream installers, operating-system packages and runtime downloads",
]

const report = (message: string) => process.stdout.write(`${message}\n`)

export default async function policy(manifest: Admission, args: Array<string>) {
  if (args.length !== 1 || args[0] !== "check") { throw new Error("usage: office policy check") }
  const minimum = manifest.policy.minimumReleaseAgeHours
  const now = Date.now()
  const errors: Array<string> = []
  function age(id: string, time: number, hours: number) {
    if (!Number.isFinite(time) || time <= 0) { errors.push(`${id}: missing or invalid release time`) }
    else if (time > now - hours * 3_600_000) { errors.push(`${id}: younger than ${hours} hours`) }
    else { report(`${id}: age >= ${hours} hours`) }
  }
  if (!Object.keys(manifest.inputDates).length) { errors.push("missing consumer lock metadata") }
  for (const [key, seconds] of Object.entries(manifest.inputDates)) {
    report(`input ${key}: UNSCREENED`)
    age(`input ${key}`, (seconds ?? 0) * 1000, minimum)
  }
  function inspect(id: string, pin: Pin, hours: number) {
    report(`${id} ${pin.version} (${pin.source}): UNSCREENED ${pin.url ?? ""}`)
    if (pin.source !== "nixpkgs") {
      if (!pin.source || !(pin.hash || pin.sha256) || !pin.url || !pin.version) { errors.push(`${id}: incomplete provenance`) }
      const date = pin.releaseDate ?? ""
      age(id, /^\d{4}-\d\d-\d\dT.*(Z|[+-]\d\d:\d\d)$/.test(date) ? Date.parse(date) : Number.NaN, hours)
    }
    for (const [i, dependency] of (pin.dependencies ?? []).entries()) {
      inspect(`${id} dependency ${i + 1}`, dependency, hours)
    }
  }
  for (const [id, tool] of Object.entries(manifest.tools)) {
    const hours = Math.max(minimum, ...Object.keys(tool.floors).map((key) => manifest.policy.ages[key] ?? minimum))
    if (tool.provenance.version !== tool.version) { errors.push(`${id}: mismatched version`) }
    inspect(id, tool.provenance, hours)
  }
  for (const [id, pin] of Object.entries(manifest.acquisitions ?? {})) { inspect(id, pin, minimum) }
  if (manifest.compose) {
    for (const path of await acquisitions(manifest.compose)) { report(`UNSCREENED: Compose ${path}`) }
  }
  for (const group of ["repos", "references"] as const) {
    for (const [name, entry] of Object.entries(manifest.workspace?.[group] ?? {})) {
      if (entry.url) { report(`UNSCREENED: Git ${group}/${name} ${entry.url}`) }
    }
  }
  if (manifest.executor) {
    for (const name of manifest.executor.catalogApps) { report(`UNSCREENED: Executor catalog ${name}`) }
    for (const name of Object.keys(manifest.executor.apps)) { report(`UNSCREENED: Executor app ${name} dependencies`) }
    report("UNSCREENED: Executor workspace uploads and server-side installs")
  }
  for (const gap of gaps) { report(`UNSCREENED: ${gap}`) }
  for (const error of errors) { report(`REJECT: ${error}`) }
  throw new Error(`cutover blocked: ${errors.length} admission error(s); Socket Firewall coverage missing`)
}
