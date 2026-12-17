import { createHash, randomBytes } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { secret } from "../runtime.ts"
import { atomic, decrypt, encrypt, type Vault } from "./secrets.ts"

interface Source { source: string; settings?: unknown }
interface Config {
  port: number
  ownerStore: string
  apps: Record<string, Source>
  catalogApps: string[]
  modules: string
  tsc: string
}
interface App {
  id: string
  slug: string
  copiedFrom?: { name: string }
  activeVersion?: string
  requirements?: { accounts?: Record<string, { scope: string; provider?: string }> }
}
interface Link { requirement: string; account: { id: string; label: string; provider?: string } }
interface Upload { path: string; content: string; encoding?: "base64"; object?: string; size?: number }
type Request = <T>(path: string, method?: string, data?: unknown) => Promise<T>
const marker = ".office-catalog"
const encode = encodeURIComponent

class Refused extends Error {}

function client(url: string, token?: string): Request {
  let cookie = ""
  return async (path, method = "GET", data) => {
    if (!path.startsWith("/api/") || new URL(url + path).origin !== url) throw new Error("invalid Executor path")
    const res = await fetch(url + path, {
      method, redirect: "error", signal: AbortSignal.timeout(120000),
      headers: { origin: url, cookie, "content-type": "application/json", ...(token && { authorization: `Bearer ${token}` }) },
      body: data === undefined ? undefined : JSON.stringify(data),
    }).catch(() => { throw new Error(`Executor ${method} failed`) })
    if (res.status === 401 || res.status === 403) throw new Refused("Executor authorization refused")
    if (!res.ok) throw new Error(`Executor ${method} ${path}: HTTP ${res.status} (response withheld)`)
    if (res.headers.has("set-cookie")) cookie = res.headers.getSetCookie().map(h => h.split(";")[0]).join("; ")
    const text = await res.text()
    try { return text ? JSON.parse(text) : null } catch { throw new Error("invalid Executor response") }
  }
}

async function access(m: Vault, cfg: Config, setup: boolean) {
  const url = `http://localhost:${cfg.port}`
  const envFile = join(m.stateDir, "data/executor/office-executor.env")
  const pointer = join(m.dir, ".office/executor/connection.json")
  if (!existsSync(pointer) || (await Bun.file(pointer).json()).url !== url) throw new Error("apply the selected Executor with office compose up first")
  if (existsSync(envFile)) {
    const token = /^EXECUTOR_TOKEN=(.+)$/m.exec(await secret(envFile))?.[1]
    if (!token) throw new Error("invalid Executor key file")
    const api = client(url, token)
    try {
      const { organization } = await api<{ organization: string }>("/api/context")
      if (!organization) throw new Error("invalid Executor context")
      return { api, base: `/api/organizations/${encode(organization)}` }
    } catch (error) {
      if (!(error instanceof Refused) || !setup) throw error
    }
  }
  if (!setup) throw new Error("run office apps setup first")
  const auth = client(url)
  const { setup: fresh } = await auth<{ setup: boolean }>("/api/auth/self-host/config")
  if (typeof fresh !== "boolean") throw new Error("invalid Executor setup status")
  const path = join(m.dir, cfg.ownerStore)
  if (!existsSync(path)) {
    if (!fresh) throw new Error("Executor already has accounts; restore the encrypted login or machine key. No account was reset")
    const email = process.env.EXECUTOR_OWNER_EMAIL ?? ""
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error("set EXECUTOR_OWNER_EMAIL for a new owner")
    encrypt(m, path, { email, password: randomBytes(32).toString("base64url"), name: `${m.name} owner`, organization: m.name })
  }
  const { email, password, name, organization } = await decrypt(m, path)
  if (!email || !password || !name || !organization) throw new Error("invalid encrypted owner")
  await auth(`/api/auth/${fresh ? "self-host/setup" : "sign-in/email"}`, "POST", {
    email, password, ...(fresh && { name, organizationName: organization }),
  })
  const org = (await auth<Array<{ id: string; name: string }>>("/api/auth/organization/list")).find(o => o.name === organization)
  if (!org || !/^[\w-]+$/.test(org.id)) throw new Error("owner organization missing")
  const { key } = await auth<{ key: string }>("/api/auth/api-key/create", "POST", { name: "office", metadata: { organization: org.id } })
  if (!key || /\s/.test(key)) throw new Error("invalid issued key")
  atomic(envFile, `EXECUTOR_TOKEN=${key}\nEXECUTOR_ORGANIZATION=${org.id}\n`)
  return access(m, cfg, false)
}

function localSources(root: string, cfg: Config) {
  const sources = new Map(Object.entries(cfg.apps))
  if (existsSync(root)) for (const entry of readdirSync(root, { withFileTypes: true })) {
    const source = join(root, entry.name)
    if (!entry.isDirectory() || !existsSync(join(source, "package.json"))) continue
    if (sources.has(entry.name)) throw new Error(`duplicate app ${entry.name}`)
    sources.set(entry.name, { source })
  }
  for (const slug of sources.keys()) if (!/^[a-z0-9][a-z0-9-]*$/.test(slug)) throw new Error("invalid local app slug")
  return sources
}

function upload(folder: Source, version: string, adopted: boolean, m: Vault) {
  const files: Upload[] = []
  function walk(dir: string) {
    for (const entry of readdirSync(join(folder.source, dir), { withFileTypes: true })) {
      if ([".git", "node_modules", marker].includes(entry.name)) continue
      const path = join(dir, entry.name)
      if (entry.isDirectory()) { walk(path); continue }
      if (!entry.isFile()) throw new Error(`not a regular app file: ${path}`)
      if (/^\.env($|\.)|[.](key|pem)$/.test(entry.name)) throw new Error("keep credentials outside app source")
      const bytes = readFileSync(join(folder.source, path))
      if (path.startsWith("ui/public/")) {
        files.push({ path, content: bytes.toString("base64"), encoding: "base64" })
        continue
      }
      let content = bytes.toString()
      if (!adopted && path === "package.json") {
        const pkg = JSON.parse(content)
        if (!pkg.dependencies?.apps) throw new Error("app needs an apps dependency")
        if (pkg.dependencies.apps !== version) {
          pkg.dependencies.apps = version
          content = JSON.stringify(pkg, null, 2) + "\n"
        }
      }
      if (!adopted && path === "package.ts" && folder.settings) content = `export const settings = ${JSON.stringify(folder.settings, null, 2)};\n`
      if (!adopted && path === "office.ts") {
        if (!m.opencode) throw new Error("office.ts needs the OpenCode server")
        const url = new URL(m.opencode.url)
        url.hostname = "host.docker.internal"
        content = Object.entries({ origin: url.origin, host: url.host, officeDirectory: m.dir })
          .map(([key, val]) => `export const ${key} = ${JSON.stringify(val)};\n`).join("")
      }
      files.push({ path, content })
    }
  }
  walk("")
  if (!["index.ts", "package.json"].every(path => files.some(file => file.path === path))) throw new Error("missing app entry or manifest")
  return files
}

async function matches(api: Request, base: string, app: App, files: Upload[]) {
  if (!app.activeVersion) return false
  const source = await api<{ files: Upload[] }>(`${base}/apps/${encode(app.id)}/source?version=${encode(app.activeVersion)}`)
  const running = new Map(source.files.map(file => [file.path, file]))
  return files.length === running.size && files.every(file => {
    const other = running.get(file.path)
    if (!other) return false
    const bytes = Buffer.from(file.content, file.encoding ?? "utf8")
    if (typeof other.content === "string") return bytes.equals(Buffer.from(other.content, other.encoding ?? "utf8"))
    return bytes.length === other.size && createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex") === other.object
  })
}

function writeFiles(dir: string, files: Upload[]) {
  for (const file of files) {
    if (file.path.split("/").some(p => !p || [".", "..", ".git", "node_modules", marker].includes(p)) ||
        file.path.includes("\\") || typeof file.content !== "string" || (file.encoding && file.encoding !== "base64")) {
      throw new Error("invalid app file or unavailable bytes")
    }
    const path = join(dir, file.path)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, Buffer.from(file.content, file.encoding ?? "utf8"), { flag: "wx" })
  }
}

async function typecheck(cfg: Config, state: string, slug: string, version: string, files: Upload[]) {
  const framework = Bun.file(join(cfg.modules, "apps/package.json"))
  if (!await framework.exists() || (await framework.json()).version !== version) {
    throw new Error(`provide screened apps@${version} in ${cfg.modules} before deploying`)
  }
  mkdirSync(state, { recursive: true, mode: 0o700 })
  const dir = mkdtempSync(join(state, "check-"))
  try {
    writeFiles(dir, files)
    symlinkSync(cfg.modules, join(dir, "node_modules"))
    const proc = Bun.spawn([cfg.tsc, "--noEmit", "--strict", "--skipLibCheck", "--module", "nodenext", "--target", "es2022", "index.ts"], {
      cwd: dir, stdout: "inherit", stderr: "inherit",
    })
    if (await proc.exited) throw new Error(`${slug} failed typecheck against apps@${version}; nothing deployed`)
  } finally { rmSync(dir, { recursive: true, force: true }) }
}

async function accounts(api: Request, base: string, app: App, installed: App[], m: Vault) {
  const path = (other: App) => `${base}/apps/${encode(other.id)}/accounts/app`
  for (const [name, req] of Object.entries(app.requirements?.accounts ?? {})) {
    if (req.scope !== "app") continue
    const valid = (link: Link) => link.requirement === name && (req.provider && link.account.provider
      ? req.provider === link.account.provider
      : name === "opencode" && m.opencode ? link.account.label.endsWith(` at host.docker.internal:${new URL(m.opencode.url).port})`) : link.account.provider === req.provider)
    if ((await api<Link[]>(path(app))).some(valid)) continue
    const target = `${path(app)}/${encode(name)}`
    let found: Link | undefined
    if (name === "opencode" && m.opencode) for (const other of installed) {
      if (app.id === other.id || other.requirements?.accounts?.[name]?.scope !== "app") continue
      found = (await api<Link[]>(path(other))).find(valid)
      if (found) break
    }
    if (found) await api(`${target}/${encode(found.account.id)}`, "PUT")
    else {
      const { url } = await api<{ url?: string }>(`${target}/connections`, "POST", {})
      const link = join(m.stateDir, "data/executor/connections", `${app.slug}-${encode(name)}`)
      if (url) atomic(link, url)
      console.log(`${app.slug}: connect ${name} via ${url ? `the private link in ${link}` : "Executor dashboard"}`)
    }
  }
}

export default async function (m: Vault & { executor?: Config }, args: string[]) {
  const [op, id] = args
  const cfg = m.executor
  if (!cfg) throw new Error("enable office.executor")
  if (!["setup", "credentials", "check", "deploy", "adopt"].includes(op)) throw new Error("usage: office apps setup|credentials|check|deploy|adopt ID")
  if (op === "credentials") {
    const data = await decrypt(m, join(m.dir, cfg.ownerStore))
    if (!data.password) throw new Error("no stored owner")
    process.stdout.write(JSON.stringify(data))
    return
  }
  const { api, base } = await access(m, cfg, op === "setup")
  if (op === "setup") return
  const root = join(m.dir, "executor-apps")
  const folders = localSources(root, cfg)
  const { version } = await api<{ version: string }>(`${base}/framework/release`)
  const installed = await api<App[]>(`${base}/apps`)
  const existing = (slug: string) => installed.find(app => app.slug === slug)
  const missing = new Map<string, string>()
  for (const slug of cfg.catalogApps) {
    const catalog = await api<Array<{ id: string; package: string }>>(`${base}/catalog?search=${encode(slug)}&limit=100`)
    const pkg = catalog.find(item => item.id === slug)?.package
    if (!pkg || (existing(slug) && existing(slug)?.copiedFrom?.name !== pkg)) throw new Error(`catalog mismatch for ${slug}`)
    if (!existing(slug)) missing.set(slug, pkg)
  }
  if (op === "adopt") {
    const app = existing(id)
    if (!cfg.catalogApps.includes(id) || !app || folders.has(id)) throw new Error("adopt an installed, selected catalog app without a local copy")
    const { files } = await api<{ files: Upload[] }>(`${base}/apps/${encode(app.id)}/source`)
    mkdirSync(root, { recursive: true })
    if (realpathSync(root) !== root || existsSync(join(root, id))) throw new Error("unsafe adoption destination")
    const dir = mkdtempSync(join(root, ".adopt-"))
    try {
      writeFiles(dir, files)
      if (!existsSync(join(dir, "index.ts")) || !existsSync(join(dir, "package.json"))) throw new Error("incomplete catalog app")
      atomic(join(dir, marker), id)
      renameSync(dir, join(root, id))
    } finally { rmSync(dir, { recursive: true, force: true }) }
    return
  }
  const changed = new Map<string, Upload[]>()
  for (const [slug, folder] of folders) {
    const app = existing(slug)
    const mark = join(folder.source, marker)
    const adopted = existsSync(mark) && (await Bun.file(mark).text()).trim() === slug && cfg.catalogApps.includes(slug)
    if (!adopted && (cfg.catalogApps.includes(slug) || app?.copiedFrom?.name?.startsWith("@executor.sh/"))) {
      throw new Error(`local app conflicts with catalog app ${slug}`)
    }
    const files = upload(folder, version, adopted, m)
    if (!app || !await matches(api, base, app, files)) changed.set(slug, files)
  }
  if (op === "check") {
    if (missing.size || changed.size) throw new Error(`pending apps: ${[...missing.keys(), ...changed.keys()].join(", ")}`)
    return
  }
  for (const [slug, files] of changed) await typecheck(cfg, m.stateDir, slug, version, files)
  for (const [slug, pkg] of missing) {
    const app = await api<App>(`${base}/apps/install`, "POST", { entry: slug, name: slug })
    if (app.slug !== slug || app.copiedFrom?.name !== pkg) throw new Error(`unexpected catalog installation ${slug}`)
    installed.push(app)
  }
  for (const [slug, files] of changed) {
    let app = existing(slug)
    if (!app) {
      app = await api<App>(`${base}/apps`, "POST", { name: slug, files })
      installed.push(app)
      if (await matches(api, base, app, files)) continue
    }
    const result = await api<{ app: App }>(`${base}/apps/${encode(app.id)}/deploy`, "POST", { files })
    Object.assign(app, result.app)
  }
  for (const slug of folders.keys()) {
    const app = existing(slug)
    if (!app) throw new Error(`missing ${slug} after deployment`)
    await accounts(api, base, app, installed, m)
  }
  atomic(join(m.dir, ".office/executor/contributed.json"), JSON.stringify(Object.keys(cfg.apps).map(slug => ({ slug, owner: slug }))))
  console.log(`${changed.size} changed, ${folders.size - changed.size} unchanged, ${missing.size} installed`)
}