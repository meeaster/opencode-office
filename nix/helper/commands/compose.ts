import { claim } from "../lifecycle.ts"
import { admitImage } from "../admission-images.ts"
import type { Images } from "../admission-images.ts"
import { createHmac, randomBytes } from "node:crypto"
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, renameSync, rmSync } from "node:fs"
import { join } from "node:path"
import { atomic, strings, value } from "./secrets.ts"
import type { Vault } from "./secrets.ts"

type Variables = Record<string, string>
interface Group {
  source: string
  environment: Variables
  secretFiles: Variables
  generated: Variables
  hook: string | null
  spawnLabel: string | null
}
export interface Project {
  services: Record<string, Group>
  override: string | null
}
interface Service {
  build?: unknown
  image?: string
  ports?: Array<string | { host_ip?: string }>
}
interface Document {
  services: Record<string, Service>
  volumes?: Record<string, { name?: string; external?: boolean } | null>
}
interface Office extends Vault, Images {
  compose?: Project
}

function docker(args: Array<string>, env: Variables = {}, stdout?: number) {
  const result = Bun.spawnSync(["docker", ...args], {
    cwd: "/",
    stdin: "ignore",
    stdout: stdout ?? "pipe",
    stderr: "ignore",
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      DOCKER_HOST: process.env.DOCKER_HOST,
      DOCKER_CONTEXT: process.env.DOCKER_CONTEXT,
      XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR,
      ...env,
    },
  })
  if (!result.success) {
    throw new Error(`docker ${args.join(" ")} failed (output withheld)`)
  }
  return result.stdout?.toString().trim() ?? ""
}

interface Fields {
  services?: unknown
  volumes?: unknown
  override?: unknown
  image?: unknown
  ports?: unknown
  source?: unknown
  environment?: unknown
  secretFiles?: unknown
  generated?: unknown
  hook?: unknown
  spawnLabel?: unknown
}
function dict(data: unknown): data is Fields {
  return data !== null && typeof data === "object" && !Array.isArray(data)
}

function document(data: unknown): data is Document {
  return (
    dict(data) &&
    dict(data.services) &&
    Object.values(data.services).every(
      (service) =>
        dict(service) &&
        (service.image === undefined || typeof service.image === "string") &&
        (service.ports === undefined ||
          (Array.isArray(service.ports) && service.ports.every((port) => typeof port === "string" || dict(port)))),
    ) &&
    (data.volumes === undefined ||
      (dict(data.volumes) && Object.values(data.volumes).every((spec) => spec === null || dict(spec))))
  )
}

function project(data: unknown): data is Project {
  return (
    dict(data) &&
    (typeof data.override === "string" || data.override === null) &&
    dict(data.services) &&
    Object.entries(data.services).every(
      ([name, s]) =>
        /^[a-z0-9][a-z0-9-]*$/.test(name) &&
        dict(s) &&
        typeof s.source === "string" &&
        strings(s.environment) &&
        strings(s.secretFiles) &&
        strings(s.generated) &&
        (s.hook === null || typeof s.hook === "string") &&
        (s.spawnLabel === null || typeof s.spawnLabel === "string"),
    )
  )
}

function parse(text: string): Document {
  const doc: unknown = Bun.YAML.parse(text)
  if (!document(doc)) {
    throw new Error("Compose definition needs services")
  }
  for (const service of Object.values(doc.services)) {
    for (const port of service.ports ?? []) {
      if (typeof port === "string" ? !port.startsWith("127.0.0.1:") : port.host_ip !== "127.0.0.1") {
        throw new Error("publish Compose ports on 127.0.0.1 only")
      }
    }
  }
  return doc
}

export type HookPhase = "before" | "after" | "check" | "removed"
export interface HookContext {
  dir: string
  stateDir: string
  services: Document["services"]
  environment: Variables
  atomic: typeof atomic
}

function isHook(module: unknown): module is { default(phase: HookPhase, context: HookContext): Promise<void> } {
  return !!module && typeof module === "object" && "default" in module && typeof module.default === "function"
}

async function hook({ dir, stateDir }: Office, group: Group, phase: HookPhase) {
  if (!group.hook) { return }
  const module: unknown = await import(group.hook)
  if (!isHook(module)) {
    throw new Error(`invalid Compose hook: ${group.hook}`)
  }
  const context: HookContext = { dir, stateDir, services: parse(group.source).services, environment: group.environment, atomic }
  await module.default(phase, context)
}

function sweep(group: Group) {
  if (!group.spawnLabel) {
    return
  }
  const ids = docker(["ps", "-aq", "--filter", `label=${group.spawnLabel}`])
  if (ids) {
    docker(["rm", "-f", ...ids.split(/\s+/)])
  }
}

async function definitions(project?: Project): Promise<Project> {
  const result: Project = { services: {}, override: project?.override ? await Bun.file(project.override).text() : null }
  for (const [name, group] of Object.entries(project?.services ?? {})) {
    result.services[name] = { ...group, source: await Bun.file(group.source).text() }
  }
  return result
}

type Acquisition = { path: string; image?: string; build?: boolean; local?: boolean }

export function checkImage(m: Images, { path, image, local }: Acquisition) {
  if (!image) { throw new Error(`blocked: Compose ${path}`) }
  if (!local) { return admitImage(m, image) }
  docker(["image", "inspect", "--format", "{{.Id}}", image])
  return { image }
}

// Only a closed inline recipe: no remote context, syntax frontend, arguments,
// extra stages, RUN, COPY, ADD or implicit pulls of the generated service tag.
function baseImage(service: Service) {
  const build = service.build
  if (service.image || !("pull_policy" in service) || service.pull_policy !== "build" ||
      !dict(build) || Object.keys(build).length !== 1 || !("dockerfile_inline" in build) ||
      typeof build.dockerfile_inline !== "string") { return }
  return /^FROM ([^\s]+)(?:\nLABEL [a-z][a-z0-9.-]*=[a-zA-Z0-9_.-]+)*\n?$/.exec(build.dockerfile_inline)?.[1]
}

export async function acquisitions(project: Project) {
  return acquisitionPaths(await definitions(project))
}

function acquisitionPaths(selected: Project) {
  const result: Array<Acquisition> = []
  function inspect(text: string, override: boolean) {
    const doc = parse(text)
    if ("include" in doc || "models" in doc || "provider" in doc) {
      result.push({ path: "external Compose source" })
    }
    for (const [name, service] of Object.entries(doc.services)) {
      if ("build" in service) {
        const base = !override && !selected.override && baseImage(service)
        if (base) {
          result.push({ path: `build ${name}: FROM ${base}`, image: base, build: true })
          continue
        }
        result.push({ path: `build ${name}: ${typeof service.build === "string" ? service.build : "see Compose build context"}` })
      }
      if ("extends" in service || "provider" in service || "models" in service ||
          "volumes" in service && Array.isArray(service.volumes) && service.volumes.some((v: unknown) => dict(v) && "type" in v && v.type === "image")) {
        result.push({ path: `external image source: ${name}` })
      }
      if (service.image || (!override && !("build" in service)) || "image" in service) {
        // A local digest is not an acquisition. An override could change pull_policy.
        const local = !selected.override && !("build" in service) &&
          "pull_policy" in service && service.pull_policy === "never" &&
          /^[a-z0-9][a-z0-9_-]*@sha256:[a-f0-9]{64}$/.test(service.image ?? "")
        result.push({ path: `image ${name}: ${service.image ?? "missing"}`, image: service.image, local })
      }
    }
  }
  for (const group of Object.values(selected.services)) { inspect(group.source, false) }
  if (selected.override) { inspect(selected.override, true) }
  return result
}

function compare(a: unknown, b: unknown) {
  return JSON.stringify(a) === JSON.stringify(b)
}

function projectFiles(m: Office, project: Project, folder: string) {
  const projectName = `office-${m.name}`
  const env: Variables = {}
  env.OFFICE_NAME = m.name
  env.OFFICE_STATE = m.stateDir
  const files: Array<string> = []
  const services = new Set<string>()
  const protectedServices = new Set<string>()
  const scoped = new Map<string, string>()
  for (const [id, group] of Object.entries(project.services)) {
    for (const variable of [...Object.keys(group.generated), ...Object.keys(group.secretFiles)]) {
      scoped.set(variable, id)
    }
  }
  function add(id: string, text: string) {
    // Compose interpolates all -f inputs from the same process environment.
    for (const match of text.matchAll(/\$\{?([A-Za-z_][A-Za-z0-9_]*)/g)) {
      const owner = scoped.get(match[1])
      if (owner && owner !== id) {
        throw new Error(`${id}: ${match[1]} is private to ${owner}`)
      }
    }
    const path = join(folder, `${id}.yaml`)
    atomic(path, text)
    files.push("-f", path)
  }
  for (const [id, group] of Object.entries(project.services)) {
    const doc = parse(group.source)
    for (const name of Object.keys(doc.services)) {
      if (services.has(name) || (project.services[name]?.hook && id !== name)) {
        throw new Error(`conflicting Compose service ${name}`)
      }
      services.add(name)
      if (group.hook) { protectedServices.add(name) }
    }
    for (const key of [
      ...Object.keys(group.environment),
      ...Object.keys(group.generated),
      ...Object.keys(group.secretFiles),
    ]) {
      if (key in env || /^(PATH$|HOME$|DOCKER_|COMPOSE_|LD_)/.test(key)) {
        throw new Error(`conflicting Compose variable ${key}`)
      }
      env[key] = group.environment[key] ?? "/not-started"
    }
    add(id, group.source)
  }
  if (project.override) {
    const doc = parse(project.override)
    if (doc.volumes || Object.keys(doc.services).some((id) => !services.has(id) || protectedServices.has(id))) {
      throw new Error("override only existing services without a hook; declare volumes in their source")
    }
    add(".override", project.override)
  }
  return {
    projectName,
    services,
    run: (args: Array<string>, runtime: Variables = {}) =>
      docker(["compose", "--env-file", "/dev/null", "-p", projectName, ...files, ...args], { ...env, ...runtime }),
  }
}

async function delivery(m: Office, project: Project, root: string) {
  const runtime: Variables = {}
  const paths = new Set<string>()
  const key = join(root, "digest-key")
  if (!existsSync(key)) {
    atomic(key, randomBytes(32))
  }
  for (const [id, group] of Object.entries(project.services)) {
    for (const [variable, name] of Object.entries(group.generated)) {
      runtime[variable] = await value(m, name)
    }
    for (const [variable, name] of Object.entries(group.secretFiles)) {
      const plain = await value(m, name)
      const digest = createHmac("sha256", await Bun.file(key).bytes())
        .update(name)
        .update("\0")
        .update(plain)
        .digest("hex")
      const path = join(root, "files", `${id}-${variable}-${digest}`)
      if (!existsSync(path)) {
        atomic(path, plain)
      }
      runtime[variable] = path
      paths.add(path)
    }
  }
  return { runtime, paths }
}

function prune(root: string, keep = new Set<string>()) {
  const dir = join(root, "files")
  if (existsSync(dir)) {
    for (const file of readdirSync(dir)) {
      const path = join(dir, file)
      if (!keep.has(path)) {
        rmSync(path)
      }
    }
  }
}

function backup(project: string, dir: string, groups: Array<Group>) {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  for (const group of groups) {
    const doc = parse(group.source)
    for (const [name, spec] of Object.entries(doc.volumes ?? {})) {
      if (!/^[\w.-]+$/.test(name) || spec?.external || spec?.name) {
        throw new Error(`expected project-owned volume ${name}`)
      }
      const volume = `${project}_${name}`
      docker(["volume", "inspect", volume])
      const image = Object.values(doc.services).find((s) => s.image)?.image
      if (!image) {
        throw new Error(`need an applied image to archive ${volume}`)
      }
      const id = docker([
        "create",
        "--pull=never",
        "--network=none",
        "--mount",
        `source=${volume},target=/archive,readonly`,
        image,
        "true",
      ])
      const file = join(dir, `${volume}.tar`)
      try {
        const fd = openSync(`${file}.part`, "wx", 0o600)
        try {
          docker(["cp", "-a", `${id}:/archive/.`, "-"], {}, fd)
        } finally {
          closeSync(fd)
        }
        if (!Bun.file(`${file}.part`).size) {
          throw new Error(`empty backup of ${volume}`)
        }
        renameSync(`${file}.part`, file)
      } finally {
        docker(["rm", id])
      }
    }
  }
}

export default async function (m: Office, args: Array<string>) {
  if (!["boot", "up", "up --upgrade", "down", "withdraw", "check", "status"].includes(args.join(" "))) {
    throw new Error("usage: office compose up [--upgrade]|down|check|status")
  }
  const [op, upgrade] = args
  const root = join(m.stateDir, "compose")
  const enabled = join(root, "enabled")
  if (op === "boot") {
    if (!existsSync(enabled)) { return }
    await claim(m)
  }
  const receipt = join(root, "applied.json")
  const old: unknown = existsSync(receipt) ? await Bun.file(receipt).json() : { services: {}, override: null }
  if (!project(old)) {
    throw new Error("invalid applied Compose record")
  }
  const previous = projectFiles(m, old, join(root, "previous"))
  if (op === "down" || op === "withdraw") {
    rmSync(enabled, { force: true })
    if (previous.services.size) {
      previous.run(["down", "--remove-orphans"])
    }
    for (const group of Object.values(old.services)) {
      sweep(group)
    }
    prune(root)
    if (op === "withdraw") { rmSync(receipt, { force: true }) }
    return
  }
  const desired = await definitions(m.compose)
  const changed = Object.keys(old.services).filter(
    (id) =>
      desired.services[id] && (!compare(desired.services[id], old.services[id]) || old.override !== desired.override),
  )
  for (const id of changed) {
    process.stdout.write(`${id}: ${upgrade ? "upgrading" : "pending; run office compose up --upgrade"}\n`)
  }
  if (op === "check" || op === "status") {
    const running = previous.services.size ? previous.run(["ps", "--services", "--status", "running"]).split("\n") : []
    process.stdout.write(
      `desired: ${Object.keys(desired.services)}; applied: ${Object.keys(old.services)}; running: ${running}\n`,
    )
    if (op === "check") {
      if (!compare(old, desired) || [...previous.services].some((name) => !running.includes(name))) {
        throw new Error("Compose pending or stopped")
      }
      for (const group of Object.values(old.services)) { await hook(m, group, "check") }
    }
    return
  }
  const next = structuredClone(desired)
  if (!upgrade && changed.length) {
    next.override = old.override
    for (const id of changed) {
      next.services[id] = old.services[id]
    }
  }
  const pathsToAcquire = acquisitionPaths(next)
  for (const entry of pathsToAcquire) { checkImage(m, entry) }
  for (const group of Object.values(next.services)) { await hook(m, group, "before") }
  const selected = projectFiles(m, next, join(root, "selected"))
  const { runtime, paths } = await delivery(m, next, root)
  if (upgrade && changed.length) {
    const groups = changed.map((id) => old.services[id])
    previous.run(["stop", ...groups.flatMap((g) => Object.keys(parse(g.source).services))])
    backup(previous.projectName, join(root, "backups", crypto.randomUUID()), groups)
  }
  for (const [id, group] of Object.entries(old.services)) {
    if (group.spawnLabel !== next.services[id]?.spawnLabel) {
      sweep(group)
    }
  }
  if (!selected.services.size && previous.services.size) {
    previous.run(["down", "--remove-orphans"])
  }
  atomic(receipt, JSON.stringify(next))
  if (selected.services.size) {
    selected.run(["up", "-d", pathsToAcquire.some(p => p.build) ? "--build" : "--no-build", "--remove-orphans"], runtime)
  }
  prune(root, paths)
  for (const [id, group] of Object.entries(old.services)) {
    if (!next.services[id]?.hook) { await hook(m, group, "removed") }
  }
  for (const group of Object.values(next.services)) { await hook(m, group, "after") }
  if (op === "up") { atomic(enabled, "") }
}
