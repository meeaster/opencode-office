import { isDeepStrictEqual } from "node:util"
import { verifyWrangler } from "../wrangler.ts"
import { evaluate, frontier, matchLeaves, sri } from "../admission-profile.ts"
import type { Request } from "../admission-profile.ts"
import { checkTwgReceipt, lockedRequest, packageReceipt, selectedLock, stage } from "../admission-stage.ts"
import { list, object, parse, string } from "../admission-json.ts"
import { existsSync, readFileSync, realpathSync } from "node:fs"
import { join, resolve } from "node:path"
import { createHash } from "node:crypto"
import { atomic } from "./secrets.ts"
import { acquisitions, checkImage } from "./compose.ts"
import type { Project } from "./compose.ts"
import { TooYoung, Withdrawn, age, artifact, covered, inventory, parseLedger, policyPath, publication, retryReason, screen } from "../admission-packages.ts"
import type { Age, Ledger } from "../admission-packages.ts"
import { assetEvidence, automaticBranch, automaticRepo } from "../admission-authority.ts"
import { eligible, gitAge, observations, observeExact, ownerInput, Pending, source } from "../admission-git.ts"
import type { GitPolicy, Lock } from "../admission-git.ts"
import { observer } from "../admission-observer.ts"
import { archiveAuthority, publicationAge, refreshPublication } from "../admission-publication.ts"
import { inputTree, nixOptions, ownerTree, revisionTree } from "../admission-nix.ts"
import { admitImage, observeImage } from "../admission-images.ts"
import type { Images } from "../admission-images.ts"

interface Pin {
  source: string
  version: string
  releaseDate: string
  url: string
  hash?: string
  sha256?: string
  executableHash?: string
  dependencies?: Array<Pin>
  artifacts?: Array<string>
  metadata?: string
  fetchName?: string
}
type Admission = GitPolicy & Images & {
  policy: { ages: Record<string, number>; sources: { releases: Array<string> } }
  admissionRecipes: ReturnType<typeof object>
  admissionRecipeSources?: { defaults: Array<string>; scoped: Array<string>; lock: ReturnType<typeof object> }
  admissionLibrary: string
  update?: { reviewedLocks?: Array<string>; automaticInputs?: Array<string>; system?: string }
  admissionLedger: string
  admissionBin?: string
  lockedInputs: Record<string, Lock>
  releases: Record<string, Pin>
  tools: Record<string, { source?: string; minAgeHours?: number | null; recipe?: string | null; floors: Record<string, string>; provenance: Pin; version: string }>
  acquisitions?: Record<string, Pin>
  workspace?: Record<"repos" | "references", Record<string, { usage: string; ref: string; url: string }>>
  compose?: Project
  executor?: { catalogApps: Array<string>; apps: Record<string, { source: string }> }
  ownerInstalled?: Record<string, string>
  claude?: { provision: boolean }
  hex?: { executable: string; model?: string }
}

function packageVersion(p: ReturnType<typeof object>) {
  if (Object.keys(p).sort().join(",") !== "source,version") {
    throw new Error(p.source === "configured" ? "invalid configured package" : "false stock claim")
  }
  return string(p.version)
}

function parsePin(data: unknown): Pin {
  const p = object(data)
  return {
    source: string(p.source ?? "upstream-release"),
    url: string(p.url), version: string(p.version), releaseDate: string(p.releaseDate),
    hash: string(p.hash ?? p.sha256),
    artifacts: list(p.artifacts ?? []).map(string),
    dependencies: list(p.dependencies ?? []).map(parsePin),
  }
}

function readInputs(path: string, prefetch?: string, automatic: Array<string> = []) {
  const lock = parse(readFileSync(path, "utf8"))
  const nodes = object(lock.nodes)
  const inputs: Record<string, Lock> = {}
  const roots = object(object(nodes[string(lock.root)]).inputs)
  if (lock.version !== 7 || !Object.keys(roots).length) { throw new Error("invalid flake.lock") }
  for (const entry of Object.values(nodes)) {
    for (const target of Object.values(object(object(entry).inputs ?? {}))) {
      if (Array.isArray(target) && target.every(part => typeof part === "string")) { continue }
      if (typeof target !== "string" || !Object.hasOwn(nodes, target) || target === lock.root) {
        throw new Error("missing flake input lock")
      }
    }
  }
  for (const [id, entry] of Object.entries(nodes)) {
    if (id === lock.root) { continue }
    const p = object(object(entry).locked)
    if (p.dir !== undefined || p.submodules || p.lfs) { throw new Error(`input ${id}: unsupported flake tree options`) }
    Object.defineProperty(inputs, id, { enumerable: true, value: {
      type: string(p.type), rev: string(p.rev), narHash: id === prefetch && p.narHash === undefined ? "" : string(p.narHash),
      host: p.host === undefined ? undefined : string(p.host),
      ref: p.ref === undefined ? undefined : string(p.ref),
      owner: p.owner === undefined ? undefined : string(p.owner),
      repo: p.repo === undefined ? undefined : string(p.repo),
      url: p.url === undefined ? undefined : string(p.url),
    } })
  }
  for (const name of automatic) {
    const id = roots[name]
    if (typeof id !== "string" || !Object.hasOwn(inputs, id)) { continue }
    const original = object(object(nodes[id]).original)
    if (source(inputs[id]) === automaticRepo && original.ref === automaticBranch && original.rev === undefined) {
      inputs[id].branch = automaticBranch
    }
  }
  if (prefetch && inputs[prefetch]?.narHash !== "") { throw new Error("expected one unhashed prefetch input") }
  return inputs
}
const hash = (p: Pin) => p.hash ?? p.sha256
const digest = (data: string) => createHash("sha256").update(data).digest("hex")
const knownBlocks = [
  "remote pre-commit hooks and hook environment installation",
  "unreviewable Compose builds and unadmitted images", "Executor catalog installs and app dependency deployment",
  "Hex model installation", "vendor installers", "Claude native installation and upgrades", "runtime pip/uv acquisition",
]

function floor(value: unknown) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) { throw new Error("invalid age floor") }
  return value
}

// A lockedRequest has already matched the controller's exact publisher,
// system, asset template and lock. Never pass it down to a companion.
function scopedRelease(m: Admission, pin: Pin, request?: Request) {
  const scope = m.admissionRecipeSources
  if (!scope?.defaults.length || !request?.recipe || request.url !== pin.url || request.hash !== hash(pin)) { return false }
  const recipe = object(request.recipe)
  return recipe.explicit === true && scope.scoped.includes(string(recipe.id)) &&
    (recipe.kind === "github-release" || recipe.kind === "distribution") &&
    scope.defaults.every(prefix => m.policy.sources.releases.includes(prefix))
}

function releaseURL(m: Admission, pin: Pin, request?: Request) {
  const url = new URL(pin.url)
  if (url.protocol !== "https:" || url.href !== pin.url || url.username || url.password || url.search || url.hash || pin.url.includes("%") ||
      (!m.policy.sources.releases.some(p => p.endsWith("/") && pin.url.startsWith(p)) && !scopedRelease(m, pin, request))) {
    throw new Error("unapproved release URL")
  }
  if (!pin.version || !/^([a-f0-9]{64}|sha256-[A-Za-z0-9+/]{43}=)$/.test(hash(pin) ?? "")) {
    throw new Error("incomplete provenance")
  }
}

function recipeRelease(m: Admission, pin: Pin) {
  return Object.values(m.admissionRecipes ?? {}).some(raw => {
    const recipe = object(raw)
    return recipe.kind === "github-release" && Object.values(object(recipe.systems)).some(system => {
      const asset = string(object(system).asset)
      return asset.split("/")[0].includes("{version}") &&
        pin.url === `https://github.com/${string(recipe.feed)}/releases/download/${asset.replaceAll("{version}", pin.version)}`
    })
  })
}

// Only the reviewed manifest and fixed public API paths authorize metadata requests.
async function release(m: Admission, p: Pin, hours: Age, gitHours: number, now: number, verify: boolean, observe: boolean, offline: boolean, request?: Request) {
  releaseURL(m, p, request)
  const known = m.releases[p.url]
  if (known && (sri(hash(known) ?? "") !== sri(hash(p) ?? "") || known.version !== p.version || known.releaseDate !== p.releaseDate)) {
    throw new Error("changed release hash or provenance")
  }
  const git = p.url.match(/^https:\/\/codeload\.github\.com\/([^/]+\/[^/]+)\/tar\.gz\/([0-9a-f]{40})$/)
  if (git) {
    const repo = `github:${git[1]}`
    const sources = m.policy.sources
    const policy = { ...m.policy, minimumReleaseAgeHours: gitHours, sources: { ...sources, flakes: [...sources.flakes, repo] } }
    return gitAge({ ...m, policy }, repo, git[2], observe, verify, Date.now, offline ? offlineMetadata : undefined)
  }
  const gh = p.url.match(/^https:\/\/github\.com\/([^/]+\/[^/]+)\/releases\/download\/([^/]+)\//)
  const h = hash(p) ?? ""
  const hex = h.startsWith("sha256-") ? Buffer.from(h.slice(7), "base64").toString("hex") : h
  if (gh) {
    if (gh[2] !== `v${p.version}` && gh[2] !== p.version &&
        !recipeRelease(m, p) &&
        !(gh[1] === "oven-sh/bun" && gh[2] === `bun-v${p.version}`)) { throw new Error("release tag/version mismatch") }
    const authority = `https://api.github.com/repos/${gh[1]}/releases/tags/${gh[2]}`
    const file = join(m.stateDir, "admission", "assets", digest(JSON.stringify([p.url, hex])))
    const receipt = m.verified?.[p.url] ?? (existsSync(file) ? parse(readFileSync(file, "utf8")) : undefined)
    if (offline && !receipt) { throw new Error("missing offline release receipt") }
    const evidence = verify || !receipt ? await assetEvidence(p.url, authority, hex, p.releaseDate) : receipt
    if (evidence.kind !== "github-release-api-time" || evidence.metadata !== authority ||
        evidence.hash !== hex || evidence.time !== p.releaseDate) { throw new Error("release metadata mismatch") }
    age(evidence.time, hours, now)
    age(string(evidence.created), hours, now)
    if (observe && (verify || !receipt)) { atomic(file, JSON.stringify(evidence)) }
    return evidence
  }
  const locked = request?.pin && object(Object.values(object(object(request.pin).systems))[0]).signature
  const confirm = observer(p.url, hex, p.version, typeof locked === "string" ? locked : undefined)
  const key = `${p.url}#sha256=${hex}` + (confirm.identity ? `&binding=${confirm.identity}` : "")
  const authority = confirm.metadata ? { metadata: confirm.metadata, confirm, distribution: confirm.distribution } : archiveAuthority(p.url, hex, p.version)
  let evidence = observations(m.stateDir)[key]
  if (observe && (!evidence || verify || confirm.metadata)) {
    try {
      if (authority && "confirm" in authority) { await refreshPublication(m.stateDir, key, authority) }
      else { await confirm() }
      evidence = observeExact(m.stateDir, key, p.url)
    } catch (error) {
      const withdrawn = Withdrawn.is(error)
      if (verify || !request?.unchanged || !(withdrawn || confirm.distribution && retryReason(error))) { throw error }
      // Exact observation and unblocked publication below. An outage also needs verified
      // warm bytes at staging; withdrawn evidence still allows fetching the locked bytes.
      if (withdrawn) { process.stderr.write(`${p.url}: ${error.message}; keeping the installed release\n`) }
      else { request.warmOnly = true }
    }
    now = Date.now()
  }
  if (!evidence || evidence.metadata !== p.url) { throw new Error("declared-unverified: no verified publication or observation") }
  if (authority) {
    if (observe && !("confirm" in authority)) { await refreshPublication(m.stateDir, key, authority) }
    const published = publicationAge(m.stateDir, key, authority, hours, now)
    if (published) { return { ...published, hash: hex } }
    if (confirm.distribution) { throw new Error("missing distribution publication") }
  }
  return { ...eligible(evidence, hours, now), hash: hex }
}

async function offlineMetadata(): Promise<never> {
  throw new Error("missing offline Git evidence")
}

export default async function policy(m: Admission, args: Array<string>) {
  const [op, dir] = args
  const admit = op === "admit"
  const flags = args.slice(admit ? 2 : 1)
  const offline = flags.includes("--offline")
  const prefetch = flags.find(f => /^--before-prefetch=[\w.-]+$/.test(f))?.split("=")[1]
  if ((offline && (!admit || !dir?.includes("#") || prefetch || flags.includes("--verify-metadata"))) ||
      (prefetch && (!admit || !flags.includes("--json") || flags.includes("--screen"))) || (admit ? !dir || dir.startsWith("-") : op !== "check") ||
      flags.some(f => f !== "--json" && !(prefetch && f === `--before-prefetch=${prefetch}`) && (!admit || !["--screen", "--verify-metadata", "--offline"].includes(f)))) {
    throw new Error("usage: office policy check [--json] | admit FLAKE-DIR[#PROFILE] [--json] [--verify-metadata | --offline] [--screen]")
  }
  const [directory, profile] = (dir ?? "").split("#")
  if (admit && dir.includes("#") && (!directory || !profile || !/^[A-Za-z0-9_-]+$/.test(profile) ||
      dir !== directory + "#" + profile || flags.includes("--screen"))) { throw new Error("expected FLAKE-DIR#PROFILE") }
  const tools: Record<string, { status: string; reason: string; source?: string; eligibleAt?: string }> = Object.fromEntries([])
  const verifiedTools = new Set<string>()
  const verify = flags.includes("--verify-metadata")
  const now = Date.now()
  const hours = m.policy.minimumReleaseAgeHours
  const paths: Array<{ path: string; classes: Array<string>; evidence?: unknown }> = []
  const blocked = [...knownBlocks]
  const reasons: Array<string> = []
  const delays = new Map<number, string>()
  function refusal(start: number) {
    const failures = reasons.slice(start)
    const reason = failures.join("; ")
    const dates = failures.flatMap((_, index) => delays.get(start + index) ?? [])
    return dates.length === failures.length
      ? { status: "pending", reason, eligibleAt: dates.sort().at(-1) }
      : { status: "refused", reason }
  }
  function row(path: string, classes: Array<string>, evidence?: unknown) { paths.push({ path, classes, evidence }) }
  async function check(id: string, fn: () => Promise<void> | void, kind = "blocked") {
    try { await fn() } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      if (Pending.is(error)) { delays.set(reasons.length, error.eligibleFrom) }
      if (TooYoung.is(error)) { delays.set(reasons.length, error.eligibleAt) }
      reasons.push(`${id}: ${reason}`)
      if (Pending.is(error)) {
        row(id, ["source-approved", "locked"], { ...error.evidence, kind: "first-seen-pending", eligibleFrom: error.eligibleFrom })
      } else {
        row(id, [], { kind, blocked: reason })
      }
    }
  }
  let ledger: Ledger = {}
  const classes = ["source-approved", "locked", "age"]
  async function pin(id: string, p: Pin, dependencies: number, floor: Age = dependencies, request?: Request, requireReceipt = false) {
    const label = id === p.url ? id : `${id} ${p.version} (${p.source}) ${p.url ?? ""}`
    await check(p.source === "upstream-release" ? label : id, async () => {
      if (!admit && p.source === "configured") {
        packageVersion(object(p))
        row(label, [], "managed by the configured package")
        return
      }
      if (p.source === "local" && !admit && !p.url && !hash(p)) {
        const lock = m.lockedInputs[id]
        if (!lock) { throw new Error("missing local tool input") }
        const repo = source(lock)
        const policy = { ...m.policy, minimumReleaseAgeHours: dependencies }
        const evidence = await gitAge({ ...m, policy }, repo, lock.rev, false, false, now)
        row(label, classes, { ...evidence, repo, rev: lock.rev })
        return
      }
      if (p.source === "nixpkgs") {
        if (p.url || hash(p)) { throw new Error("external pin cannot claim nixpkgs provenance") }
        row(label, ["signed-cache"])
        return
      }
      if (p.source === "npm" || p.source === "cargo") {
        age(p.releaseDate, floor, now)
        if (!hash(p)) { throw new Error("incomplete provenance") }
        if (!admit) {
          const file = packageReceipt(m.stateDir, p.url, string(hash(p)))
          if (existsSync(file)) {
            const text = readFileSync(file, "utf8")
            ledger[p.url] = parseLedger(text)[p.url]
            if (p.executableHash) { checkTwgReceipt(object(parse(text)[p.url]), p.executableHash, floor, now) }
          } else if (requireReceipt) { throw new Error("missing Wrangler screening receipt") }
          else if (p.executableHash) { throw new Error("missing TWG screening receipt") }
        }
        const receipt = ledger[p.url]
        if (!receipt) { throw new Error("missing ledger entry") }
        if (requireReceipt && receipt.releaseDate !== p.releaseDate) { throw new Error("Wrangler publication mismatch") }
        const a = artifact(p.source, receipt.name, p.version, hash(p) ?? "", p.url)
        covered(a, ledger, floor, now)
        row(label, [...classes, "screened"], { kind: "registry-publish-time", ...receipt })
        for (const url of p.artifacts ?? []) {
          const r = covered(ledger[url], ledger, dependencies, now)
          row(url, [...classes, "screened"], { kind: "registry-publish-time", ...r })
        }
      } else {
        if (p.source !== "upstream-release") { throw new Error("unapproved acquisition type") }
        row(label, classes, await release(m, p, floor, dependencies, now, verify, admit && !offline, offline, request))
      }
    }, p.source === "upstream-release" ? "declared-unverified" : "blocked")
    for (const [i, child] of (p.dependencies ?? []).entries()) { await pin(`${id} dependency ${i + 1}`, child, dependencies, dependencies, undefined, requireReceipt) }
  }

  await check("policy", async () => {
    if (!Number.isInteger(hours) || hours < 72) { throw new Error("minimum age must be at least 72 hours") }
    const root = admit ? resolve(directory) : ""
    if (profile && realpathSync(root) !== root) { throw new Error("linked flake directory") }
    let options: Array<string> | undefined
    await check("Nix", () => { options = nixOptions(); row("Nix substituters", ["signed-cache"]) })
    const trees = new Map<string, string>()
    const lockFile = admit ? policyPath(root, "flake.lock") : ""
    const inputs = admit ? readInputs(lockFile, prefetch, m.update?.automaticInputs) : m.lockedInputs
    const reviewed = profile && m.update?.reviewedLocks?.includes(digest(readFileSync(lockFile, "utf8")))
    if (!Object.keys(inputs).length) { throw new Error("missing consumer lock metadata") }
    for (const [id, lock] of Object.entries(inputs)) {
      await check(`input ${id}`, async () => {
        if (id !== prefetch && !/^sha256-[A-Za-z0-9+/]{43}=$/.test(lock?.narHash)) { throw new Error("missing input narHash") }
        const repo = source(lock)
        if (ownerInput(m, repo, lock, root)) {
          if (!options) { throw new Error("cannot verify reviewed input without trusted Nix settings") }
          const path = ownerTree(options, repo, lock.rev, lock.narHash)
          trees.set(id, path)
          row(`input ${id}`, ["source-approved", "locked", "owner-reviewed"], {
            kind: "owner-reviewed", repo, rev: lock.rev, narHash: lock.narHash,
          })
          return
        }
        const tree = async (pending: boolean) => {
          if (!admit || !options || prefetch) { return }
          const path = await inputTree(options, repo, lock.rev, lock.narHash, pending || offline)
          if (offline && !path) { throw new Error("locked input missing from offline store") }
          if (path) { trees.set(id, path) }
        }
        const applied = Object.values(m.lockedInputs ?? {}).some(other =>
          other.rev === lock.rev && other.narHash === lock.narHash && source(other) === repo)
        const observed = (observe: boolean) =>
          gitAge(m, repo, lock.rev, observe, verify, Date.now, offline ? offlineMetadata : undefined, lock.branch)
        const evidence = await observed(admit && !offline).catch((error: unknown) => {
          // An outage must not block an automatic revision that is already applied.
          // Its saved observation still has to be mature.
          if (verify || !lock.branch || !applied || !retryReason(error)) { throw error }
          return observed(false)
        }).catch(async (error: unknown) => {
          if (Pending.is(error)) {
            // Local inspection is optional until the age gate opens.
            try { await tree(true) } catch { throw error }
          }
          throw error
        })
        if (id === prefetch) {
          row(`input ${id}`, ["source-approved", "age"], { ...evidence, repo, rev: lock.rev })
          return
        }
        if (evidence.narHash && evidence.narHash !== lock.narHash) { throw new Error("changed input narHash") }
        if (profile && !prefetch && !reviewed && !evidence.narHash && !applied) {
          if (!lock.branch) { throw new Error("no reviewed revision and tree hash binding") }
          if (!options) { throw new Error("cannot verify automatic input without trusted Nix settings") }
          revisionTree(options, repo, lock.rev, lock.narHash, offline)
        }
        await tree(false)
        row(`input ${id}`, classes, { ...evidence, repo, rev: lock.rev, narHash: lock.narHash })
      })
    }
    if (admit) {
      const inspectImages = async (root: string, prefix: string, minimumReleaseAgeHours = hours) => {
        const folder = policyPath(root, "nix", "policy")
        const file = policyPath(folder, "ledger.json")
        const seal = policyPath(folder, "ledger.sha256")
        const existing = existsSync(file) ? readFileSync(file, "utf8") : undefined
        const images = existing ? parse(existing).images : undefined
        if (existing !== undefined && digest(existing) !== readFileSync(seal, "utf8").trim()) {
          throw new Error("modified admission ledger")
        }
        const records = object(images ?? {})
        for (const [image, value] of Object.entries(records)) {
          await check(prefix + image, async () => {
            const r = object(value)
            const trusted = m.imageLedger?.[image]
            if (!trusted || Object.keys(r).length !== 2 || trusted.metadata !== r.metadata || trusted.releaseDate !== r.releaseDate) {
              throw new Error("modified or untrusted image receipt")
            }
            const trustedImages = { ...m, policy: { ...m.policy, minimumReleaseAgeHours } }
            row(prefix + image, classes, offline ? admitImage(trustedImages, image) : await observeImage(trustedImages, image, verify))
          }, "declared-unverified")
        }
        if (!prefix && Object.keys(m.imageLedger ?? {}).some(image => !Object.hasOwn(records, image))) {
          throw new Error("missing trusted image receipt")
        }
        return { folder, file, seal, existing, images }
      }
      if (profile && prefetch) { return }
      if (profile) {
        if (!options || reasons.length) { return }
        const settings = options
        const stock = Object.keys(inputs).find(id => !inputs[id].branch && source(inputs[id]) === "github:NixOS/nixpkgs")
        const nixpkgs = stock && trees.get(stock)
        if (!nixpkgs) { throw new Error("missing approved locked nixpkgs") }
        const selected = evaluate(root, profile, inputs, options)
        const system = string(selected.system)
        const policy = object(selected.policy)
        const minimum = Math.max(hours, floor(policy.minimumReleaseAgeHours))
        if (selected.compose) { await inspectImages(root, "", minimum) }
        const declared: Array<Request> = []
        const upstream = new Map<string, Array<{ request: Request; hours: Age }>>()
        ledger = parseLedger(readFileSync(m.admissionLedger, "utf8"))
        function declare(p: Pin, staged = false) {
          if (!staged && (p.source === "upstream-release" || p.source === "npm" || p.source === "cargo")) {
            if (p.source === "upstream-release" && !m.releases[p.url]) { throw new Error(`unreviewed release: ${p.url}`) }
            const crate = ledger[p.url]
            const name = crate?.source === "cargo" ? `${crate.name}-${crate.version}.tar.gz` : m.releases[p.url]?.fetchName
            declared.push({ url: p.url, hash: string(hash(p)), name })
          }
          if (p.artifacts?.length && p.source !== "npm" && p.source !== "cargo") { throw new Error("unexpected package artifacts") }
          for (const url of p.artifacts ?? []) {
            const receipt = ledger[url]
            const hash = string(receipt?.integrity)
            if (receipt.source === "cargo") {
              // nixpkgs importCargoLock uses the CDN's /download spelling.
              const { name, version } = receipt
              const download = `https://static.crates.io/crates/${name}/${version}/download`
              declared.push({ url: download, hash, name: `crate-${name}-${version}.tar.gz` })
            } else {
              declared.push({ url, hash })
            }
          }
          for (const child of p.dependencies ?? []) { declare(child) }
        }
        let lock: ReturnType<typeof object> | undefined
        for (const [id, raw] of Object.entries(object(selected.tools))) {
          const start = reasons.length
          const t = object(raw)
          const provenance = object(t.provenance)
          await check(id, async () => {
            const consumers = Object.keys(object(t.floors))
            const ages = object(policy.ages)
            const consumer = Math.max(0, ...consumers.flatMap(key => [floor(m.policy.ages[key] ?? 0), floor(ages[key] ?? 0)]))
            const required = Math.max(minimum, consumer)
            // A candidate cannot grant itself an exception or relabel a different release.
            const trusted = m.tools?.[id]
            const sameTool = t.source === "upstream" ? trusted?.recipe === t.recipe :
              !trusted?.recipe && trusted?.provenance?.url === provenance.url
            // Switching sources loses permission to shorten the wait, but
            // preserves a stricter owner floor on the same named tool. An applied
            // zero is the owner trusting this tool outright, so it also covers a
            // move to or from the publisher channel; the candidate still needs zero.
            const applied = floor(trusted?.minAgeHours ?? hours)
            const trustedSwitch = trusted?.minAgeHours === 0 && (trusted.source === "upstream") !== (t.source === "upstream")
            const primary = { toolHours: Math.max(consumer, applied, sameTool || trustedSwitch ? 0 : hours, floor(t.minAgeHours ?? policy.minimumReleaseAgeHours)) }
            if (string(t.version) !== provenance.version || (t.hold !== undefined && t.hold !== null && t.hold !== t.version)) { throw new Error("version or hold mismatch") }
            let request: Request | undefined
            if (t.source === "upstream") {
              if (t.recipe !== (id === "claude" ? "claude-code" : id)) { throw new Error("tool/recipe identity mismatch") }
              lock ??= selectedLock(root, selected.toolsLock)
              request = lockedRequest(lock, string(t.recipe), m.admissionRecipes, system, provenance)
              request.unchanged = sameTool && trusted?.source === "upstream" && trusted.version === t.version &&
                isDeepStrictEqual(trusted.provenance, provenance)
              const requests = [{ request, hours: primary as Age }]
              for (const dependency of request.dependencies ?? []) { requests.unshift({ request: dependency, hours: required }) }
              for (const item of requests) { declared.push(item.request) }
              upstream.set(id, requests)
              if (id === "wrangler") {
                age(string(provenance.releaseDate), primary, now)
                await verifyWrangler(request, m.stateDir, required, offline, verify)
              }
              if (provenance.source === "npm") { return }
              if (provenance.source === "cargo") {
                const p = parsePin(provenance)
                declare(p, true)
                for (const url of p.artifacts ?? []) {
                  const receipt = covered(ledger[url], ledger, required, now)
                  row(url, [...classes, "screened"], { kind: "registry-publish-time", ...receipt })
                }
                return
              }
            }
            if (provenance.source === "nixpkgs" || provenance.source === "configured") {
              packageVersion(provenance)
              return
            }
            if (provenance.source === "local" && inputs[id]) {
              await gitAge({ ...m, policy: { ...m.policy, minimumReleaseAgeHours: required } }, source(inputs[id]), inputs[id].rev, !offline && inputs[id].type === "git", false, Date.now, offline ? offlineMetadata : undefined)
              return
            }
            const p = parsePin(provenance)
            if (t.source !== "upstream") { declare(p) }
            else if (t.recipe !== "rust") { for (const child of p.dependencies ?? []) { declare(child) } }
            await pin(id, p, required, primary, request)
          })
          tools[id] = reasons.length > start ? refusal(start) :
            { status: t.hold ? "held" : provenance.source === "nixpkgs" ? "stock" : "admitted", reason: "selected evidence verified" }
          if (provenance.source === "configured") { tools[id].source = "configured" }
        }
        for (const [id, raw] of Object.entries(object(selected.acquisitions))) {
          const acquisition = object(raw)
          if (acquisition.source === "nixpkgs") {
            row(`${id} ${packageVersion(acquisition)} (nixpkgs)`, ["signed-cache"])
            continue
          }
          const p = parsePin(raw)
          declare(p)
          await pin(id, p, minimum)
        }
        const automatic = Object.keys(inputs).filter(id => inputs[id].branch).flatMap(id => trees.get(id) ?? [])
        const leaves = frontier(selected, nixpkgs, m.admissionLibrary, options, automatic)
        const matches = matchLeaves(leaves, declared, m.admissionLibrary, nixpkgs, system, options)
        row(`profile ${profile}`, ["selected-closure"], { drvPath: selected.drvPath, outPath: selected.output, leaves })
        // Only the recipe tools still need staging after the closure matches.
        for (const id of Object.keys(tools)) {
          if (!upstream.has(id)) { verifiedTools.add(id) }
        }
        if (reasons.length) { return }
        for (const [id, requests] of upstream) {
          const start = reasons.length
          await check(id, async () => {
            for (const { request, hours } of requests) {
              const leaf = matches.get(request)
              if (!leaf) { throw new Error("missing selected fixed output") }
              const evidence = await stage(m, request, hours, leaf.path, settings, verify, offline)
              row(request.url, [...classes, "staged", ...(evidence ? ["screened"] : [])], { path: leaf.path, receipt: evidence })
            }
            verifiedTools.add(id)
          })
          if (reasons.length > start) { tools[id] = refusal(start) }
        }
        return
      }
      const candidateAge = Math.max(hours, ...Object.values(m.policy.ages))
      const receipts = join(m.stateDir, "admission", "receipts")
      const inspect = async (root: string, prefix: string) => {
        const pins = inventory(root)
        const { folder, file, seal, existing, images } = await inspectImages(root, prefix)
        if (!prefix && flags.includes("--screen")) {
          if (realpathSync(folder) !== folder) { throw new Error("refusing symlinked ledger directory") }
          if (!m.admissionBin || !pins.length) { throw new Error("enable office.policy.screening and declare packages") }
        } else if (pins.length || existsSync(file)) {
          if (existing === undefined) { throw new Error("missing nix/policy/ledger.json") }
          const candidate = parseLedger(existing)
          const trusted = parseLedger(readFileSync(m.admissionLedger, "utf8"))
          for (const a of pins) {
            const r = covered(a, candidate, candidateAge, now)
            const encoded = JSON.stringify(r)
            if (JSON.stringify(trusted[a.url]) !== encoded && (!existsSync(join(receipts, digest(encoded))) ||
                !readFileSync(join(receipts, digest(encoded))).equals(Buffer.from(encoded)))) {
              throw new Error(`modified or untrusted receipt: ${a.name}@${a.version}; run --screen`)
            }
            if (verify && await publication(a) !== r.releaseDate) { throw new Error("registry metadata mismatch") }
            ledger[a.url] = r
            row(prefix + a.url, [...classes, "screened"], { kind: "registry-publish-time", ...r })
          }
        }
        const f = policyPath(folder, "releases.json")
        if (existsSync(f)) {
          const declared = parse(readFileSync(f, "utf8"))
          for (const [id, entry] of Object.entries(object(declared))) {
            const label = prefix + id
            await check(label, () => pin(label, parsePin(entry), candidateAge))
          }
        }
        return { pins, images, folder, file, seal }
      }
      for (const [id, path] of trees) {
        await check(`input ${id} nix/policy`, async () => { await inspect(path, `input ${id}: `) })
      }
      const { pins, images, folder, file, seal } = await inspect(root, "")
      if (!reasons.length && m.admissionBin && flags.includes("--screen")) {
        ledger = await screen(pins, m.admissionBin, candidateAge, undefined, folder)
        const data = JSON.stringify({ ...ledger, images }, null, 2) + "\n"
        for (const r of Object.values(parseLedger(data))) {
          const encoded = JSON.stringify(r)
          atomic(join(receipts, digest(encoded)), encoded)
        }
        atomic(file, data)
        atomic(seal, digest(data) + "\n")
        for (const r of Object.values(ledger)) { row(r.url, [...classes, "screened"], { kind: "registry-publish-time", ...r }) }
      }
      return
    }
    ledger = parseLedger(readFileSync(m.admissionLedger, "utf8"))
    for (const [id, t] of Object.entries(m.tools)) {
      if (t.provenance.version !== t.version) { reasons.push(`${id}: mismatched version`) }
      const consumer = Math.max(0, ...Object.keys(t.floors).map(k => floor(m.policy.ages[k] ?? 0)))
      await check(id, async () => {
        const scope = m.admissionRecipeSources
        const dependencies = Math.max(hours, consumer)
        const wrangler = id === "wrangler" && t.source === "upstream"
        const request = t.source === "upstream" && t.recipe === id && scope && Object.hasOwn(object(scope.lock.tools), id)
          ? lockedRequest(scope.lock, id, m.admissionRecipes, string(m.update?.system), object(t.provenance))
          : undefined
        if (wrangler) {
          if (!request) { throw new Error("missing applied Wrangler lock") }
          await verifyWrangler(request, m.stateDir, dependencies, true, false)
        }
        await pin(id, t.provenance, dependencies, { toolHours: Math.max(consumer, floor(t.minAgeHours ?? hours)) }, request, wrangler)
      })
    }
    for (const [id, p] of Object.entries(m.acquisitions ?? {})) { await pin(id, p, hours) }
    for (const group of ["repos", "references"] as const) {
      for (const [id, entry] of Object.entries(m.workspace?.[group] ?? {})) {
        const label = `Git ${group}/${id}`
        if (entry.usage === "workspace") { row(label, [], "workspace content"); continue }
        await check(label, async () => {
          const repo = entry.url.match(/^https:\/\/github\.com\/([\w.-]+\/[\w.-]+?)\.git$/)?.[1]
          if (!repo || group !== "references") { throw new Error("mutable executable repository") }
          row(label, classes, await gitAge(m, "github:" + repo, entry.ref, false, false, now))
        })
      }
    }
    if (m.compose) {
      for (const entry of await acquisitions(m.compose)) {
        await check(`Compose ${entry.path}`, () => {
          row(`Compose ${entry.path}`, entry.local ? ["owner-installed"] : classes, checkImage(m, entry))
        })
      }
    }
    if (m.executor) {
      for (const id of m.executor.catalogApps) { await check(`Executor catalog ${id}`, () => { throw new Error("blocked: server-side installation") }) }
      for (const id of Object.keys(m.executor.apps)) { await check(`Executor app ${id}`, () => { throw new Error("blocked: dependency deployment") }) }
    }
    const installed = { ...m.ownerInstalled, Claude: m.claude && !m.claude.provision ? "claude" : "", Hex: m.hex?.executable }
    for (const [id, bin] of Object.entries(installed)) {
      if (!bin) { continue }
      await check(id, () => {
        const child = Bun.spawnSync([bin, "--version"], { env: { ...process.env, DISABLE_AUTOUPDATER: "1" }, timeout: 5000 })
        const version = child.stdout.toString().match(/\d+\.\d+(?:\.\d+)?/)?.[0]
        if (!child.success || !version) { throw new Error("owner-installed version not observed") }
        row(id, ["owner-installed"], { version })
        if (id === "Hex" && m.hex?.model) {
          const result = Bun.spawnSync([bin, "model", "list", "--json"], { timeout: 5000 })
          const body = parse(result.stdout.toString())
          if (!result.success || body.status !== "models" ||
              !list(body.models).map(object).some(model => model.selected === true && model.id === m.hex?.model)) {
            throw new Error("blocked: Hex model installation required")
          }
        }
      })
    }
  })
  const traffic = {
    metadata: "Git observations and publication queries are metadata only, not screened downloads",
    downloads: offline ? "offline: local inputs and receipts only" : flags.includes("--screen") ? "cold package downloads via Socket Firewall when eligible" :
      profile ? "eligible locked input trees and verified selected tool payloads" : admit ? "eligible locked input trees may be prefetched; no release or package downloads" : "no artifact downloads; screened records describe exact bytes at admission",
  }
  const ok = !reasons.length
  if (profile && !ok) {
    for (const [id, tool] of Object.entries(tools)) {
      if (verifiedTools.has(id)) { continue }
      if (tool.status !== "refused" && tool.status !== "pending") { tool.status = "refused"; tool.reason = `profile blocked before verification: ${reasons[0]}` }
    }
    for (const reason of reasons) {
      const id = reason.match(/office\.tools(?:\.|: )([\w-]+)/)?.[1]
      if (id && !tools[id]) { tools[id] = { status: "refused", reason } }
    }
  }
  if (flags.includes("--json")) {
    process.stdout.write(JSON.stringify({ ok: ok && !prefetch, prefetchAllowed: prefetch && ok, paths, blocked, reasons, traffic, tools }) + "\n")
  } else {
    process.stdout.write(`${traffic.metadata}\n${traffic.downloads}\n`)
    process.stdout.write("Path\tEvidence classes\tEvidence\n")
    for (const p of paths) { process.stdout.write(`${p.path}\t${p.classes.join(", ")}\t${JSON.stringify(p.evidence ?? "")}\n`) }
    for (const text of blocked) { process.stdout.write(`BLOCKED: ${text}\n`) }
    for (const reason of reasons) { process.stdout.write(`REJECT: ${reason}\n`) }
  }
  if (!ok) { process.exitCode = 1 }
}
