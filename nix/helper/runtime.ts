import { readlink, stat } from "node:fs/promises"
import { listener } from "./listener.ts"

type Contributions = { skills: Array<string>; plugins: Array<string>; mcp: Array<string> }
export interface Server {
  url: string
  version: string
  configDir: string
  directory?: string
  configSource?: string
  executable?: string
  passwordFile: string
  readinessTimeout?: number
  expect: Contributions
}

export interface Manifest {
  name: string
  dir: string
  stateDir: string
  machine: { managing: boolean; claim: string }
  tools: Record<string, { bins: Record<string, string>; version: string }>
  secrets: Record<string, string>
  checks: Record<string, string>
  jobs: Record<string, { schedule: string }>
  updateLauncher?: string
  jobPrograms: Record<string, string>
  lifecycle: Record<string, string>
  services: Record<string, { unit: string; afterUpgrade: "hold" | "restart" }>
  opencode?: Server
}

export async function secret(path: string) {
  const info = await stat(path)
  if (!info.isFile() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0) {
    throw new Error(`expected an owner-only private file: ${path}`)
  }
  const value = (await Bun.file(path).text()).trimEnd()
  if (!value) { throw new Error(`empty secret file: ${path}`) }
  return value
}

interface Item {
  id?: unknown
  name?: unknown
  state?: unknown
  status?: unknown
  version?: unknown
  pid?: unknown
  data?: unknown
  path?: unknown
  type?: unknown
}

function isItem(value: unknown): value is Item {
  return typeof value === "object" && value !== null
}

function item(value: unknown) {
  if (!isItem(value)) { throw new Error("invalid OpenCode record") }
  return value
}

function text(value: unknown) {
  if (typeof value !== "string") { throw new Error("invalid OpenCode text field") }
  return value
}

function rows(value: unknown) {
  if (!Array.isArray(value)) { throw new Error("invalid OpenCode list") }
  return value.map(item)
}

function data(value: unknown) {
  return rows(item(value).data)
}

export async function observe(server: Server) {
  const owner = server.executable ? listener(server) : undefined
  if (server.executable && !owner) { throw new Error("OpenCode is not listening") }
  const password = await secret(server.passwordFile)
  const authorization = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`
  async function api<T>(route: string, parse: (value: unknown) => T): Promise<T> {
    const response = await fetch(`${server.url}/api/${route}`, {
      // Service mode changes cwd to home. Probe the workspace, including its project plugins.
      headers: server.directory ? { authorization, "x-opencode-directory": encodeURIComponent(server.directory) } : { authorization },
      redirect: "error",
      signal: AbortSignal.timeout(Math.max(3000, (server.readinessTimeout ?? 30) * 100)),
    })
    if (!response.ok) { throw new Error(`OpenCode ${route}: HTTP ${response.status}`) }
    return parse(await response.json())
  }
  const [info, configs, skills, plugins, mcp] = await Promise.all([
    api("info", item), api("config", rows), api("skill", data), api("plugin", data), api("mcp", data),
  ])
  const version = text(info.version)
  const pid = info.pid
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) {
    throw new Error("invalid OpenCode PID")
  }
  if (owner && owner !== pid) { throw new Error("OpenCode PID differs from socket owner") }
  const loaded: Contributions = {
    skills: skills.map((entry) => text(entry.id)),
    plugins: plugins
      .filter((entry) => item(entry.state).status === "active")
      .map((entry) => text(entry.id)),
    mcp: mcp
      .filter((entry) => item(entry.status).status === "connected")
      .map((entry) => text(entry.name)),
  }
  const directories = configs.filter((entry) => text(entry.type) === "directory")
    .map((entry) => text(entry.path))
  const problems: Array<string> = []
  if (version !== server.version) { problems.push(`expected ${server.version}, running ${version}`) }
  if (!directories.includes(server.configDir)) { problems.push(`configuration ${server.configDir} not loaded`) }
  if (server.configSource && await readlink(`${server.configDir}/opencode.json`) !== server.configSource) {
    problems.push(`configuration ${server.configSource} not loaded`)
  }
  for (const kind of ["skills", "plugins", "mcp"] as const) {
    const missing = server.expect[kind].filter((key) => !loaded[kind].includes(key))
    if (missing.length) { problems.push(`missing ${kind}: ${missing.join(", ")}`) }
  }
  return { version, pid, directories, loaded, problems }
}

export async function ready(server: Server, seconds = server.readinessTimeout ?? 30) {
  const deadline = Date.now() + seconds * 1000
  for (;;) {
    try {
      const running = await observe(server)
      if (!running.problems.length) { return running }
      throw new Error(running.problems.join("; "))
    } catch (error) {
      if (Date.now() >= deadline) { throw error }
      await Bun.sleep(300)
    }
  }
}
