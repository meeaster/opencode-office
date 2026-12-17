import { createHash, randomBytes } from "node:crypto"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { dirname, join } from "node:path"
import { secret } from "../runtime.ts"
import { atomic, decrypt, encrypt } from "./secrets.ts"
import type { Vault } from "./secrets.ts"

interface Source {
  owner?: string
  source: string
  settings?: unknown
}
interface Config {
  port: number
  ownerStore: string
  apps: Record<string, Source>
  catalogApps: Array<string>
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
interface Link {
  requirement: string
  account: { id: string; label: string; provider?: string }
}
interface Upload {
  path: string
  content: string
  encoding?: "base64"
  object?: string
  size?: number
}
type Request = (path: string, method?: string, data?: unknown) => Promise<ResponseFields | Array<ResponseFields> | null>
const marker = ".office-catalog"
const encode = encodeURIComponent

const refused = new Error("Executor authorization refused")

interface ResponseFields {
  id?: unknown
  name?: unknown
  slug?: unknown
  app?: unknown
  version?: unknown
  url?: unknown
  organization?: unknown
  setup?: unknown
  key?: unknown
  files?: unknown
  path?: unknown
  account?: unknown
  requirement?: unknown
  package?: unknown
  dependencies?: unknown
  apps?: unknown
}
function object(data: unknown): data is ResponseFields {
  return data !== null && typeof data === "object" && !Array.isArray(data)
}
function fields(data: unknown) {
  if (!object(data)) {
    throw new Error("expected JSON object")
  }
  return data
}

function rows(data: unknown): Array<ResponseFields> {
  if (!Array.isArray(data)) {
    throw new Error("expected Executor list")
  }
  return data.map(fields)
}
function appRecord(data: unknown): data is App {
  return (
    object(data) &&
    typeof data.id === "string" &&
    typeof data.slug === "string" &&
    /^[a-z0-9][a-z0-9-]*$/.test(data.slug)
  )
}
function installedApp(data: unknown) {
  if (!appRecord(data)) {
    throw new Error("invalid Executor app")
  }
  return data
}
function links(data: unknown) {
  return rows(data).map((link) => {
    if (!isLink(link)) {
      throw new Error("invalid account link")
    }
    return link
  })
}
function isLink(link: ResponseFields): link is Link {
  return typeof link.requirement === "string" && object(link.account) && typeof link.account.id === "string"
}
function sourceFiles(data: unknown) {
  return rows(fields(data).files).map((file) => {
    if (!sourceEntry(file)) {
      throw new Error("invalid source file")
    }
    return file
  })
}
function sourceEntry(data: ResponseFields): data is Upload {
  return typeof data.path === "string"
}

function client(url: string, token?: string): Request {
  let cookie = ""
  return async (path, method = "GET", data) => {
    if (!path.startsWith("/api/") || new URL(url + path).origin !== url) {
      throw new Error("invalid Executor path")
    }
    const res = await fetch(url + path, {
      method,
      redirect: "error",
      signal: AbortSignal.timeout(120_000),
      headers: {
        origin: url,
        cookie,
        "content-type": "application/json",
        ...(token && { authorization: `Bearer ${token}` }),
      },
      body: data === undefined ? undefined : JSON.stringify(data),
    }).catch(() => {
      throw new Error(`Executor ${method} failed`)
    })
    if (res.status === 401 || res.status === 403) {
      throw refused
    }
    if (!res.ok) {
      throw new Error(`Executor ${method} ${path}: HTTP ${res.status} (response withheld)`)
    }
    if (res.headers.has("set-cookie")) {
      cookie = res.headers
        .getSetCookie()
        .map((h) => h.split(";")[0])
        .join("; ")
    }
    if (res.status === 204) {
      return null
    }
    const text = await res.text()
    try {
      const parsed: unknown = text ? JSON.parse(text) : null
      return parsed === null ? null : Array.isArray(parsed) ? rows(parsed) : fields(parsed)
    } catch {
      throw new Error("invalid Executor response")
    }
  }
}

async function access(m: Vault, cfg: Config, setup: boolean) {
  const url = `http://localhost:${cfg.port}`
  const envFile = join(m.stateDir, "data/executor/office-executor.env")
  const pointer = join(m.dir, ".office/executor/connection.json")
  if (!existsSync(pointer) || fields(await Bun.file(pointer).json()).url !== url) {
    throw new Error("apply the selected Executor with office compose up first")
  }
  const override = process.env.EXECUTOR_TOKEN?.trim()
  if (override || existsSync(envFile)) {
    const token = override || /^EXECUTOR_TOKEN=(.+)$/m.exec(await secret(envFile))?.[1]
    if (!token) {
      throw new Error("invalid Executor key file")
    }
    const api = client(url, token)
    try {
      const { organization } = fields(await api("/api/context"))
      if (typeof organization !== "string" || !organization) {
        throw new Error("invalid Executor context")
      }
      return { api, base: `/api/organizations/${encode(organization)}` }
    } catch (error) {
      if (error !== refused || !setup || override) {
        throw error
      }
    }
  }
  if (!setup) {
    throw new Error("run office apps setup first")
  }
  const auth = client(url)
  const { setup: fresh } = fields(await auth("/api/auth/self-host/config"))
  if (typeof fresh !== "boolean") {
    throw new Error("invalid Executor setup status")
  }
  const path = join(m.dir, cfg.ownerStore)
  if (!existsSync(path)) {
    if (!fresh) {
      throw new Error("Executor already has accounts; restore the encrypted login or machine key. No account was reset")
    }
    const email = process.env.EXECUTOR_OWNER_EMAIL ?? ""
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      throw new Error("set EXECUTOR_OWNER_EMAIL for a new owner")
    }
    encrypt(m, path, {
      email,
      password: randomBytes(32).toString("base64url"),
      name: `${m.name} owner`,
      organization: m.name,
    })
  }
  const { email, password, name, organization } = await decrypt(m, path)
  if (!email || !password || !name || !organization) {
    throw new Error("invalid encrypted owner")
  }
  await auth(`/api/auth/${fresh ? "self-host/setup" : "sign-in/email"}`, "POST", {
    email,
    password,
    ...(fresh && { name, organizationName: organization }),
  })
  const org = rows(await auth("/api/auth/organization/list")).find((o) => o.name === organization)
  if (typeof org?.id !== "string" || !/^[\w-]+$/.test(org.id)) {
    throw new Error("owner organization missing")
  }
  const { key } = fields(
    await auth("/api/auth/api-key/create", "POST", {
      name: "office",
      metadata: { organization: org.id },
    }),
  )
  if (typeof key !== "string" || !key || /\s/.test(key)) {
    throw new Error("invalid issued key")
  }
  atomic(envFile, `EXECUTOR_TOKEN=${key}\nEXECUTOR_ORGANIZATION=${org.id}\n`)
  return access(m, cfg, false)
}

function localSources(root: string, cfg: Config) {
  const sources = new Map(Object.entries(cfg.apps))
  if (existsSync(root)) {
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      const source = join(root, entry.name)
      if (!entry.isDirectory() || !existsSync(join(source, "package.json"))) {
        continue
      }
      if (sources.has(entry.name)) {
        throw new Error(`duplicate app ${entry.name}`)
      }
      sources.set(entry.name, { source })
    }
  }
  for (const slug of sources.keys()) {
    if (!/^[a-z0-9][a-z0-9-]*$/.test(slug)) {
      throw new Error("invalid local app slug")
    }
  }
  return sources
}

function upload(folder: Source, version: string, adopted: boolean, m: Vault) {
  const files: Array<Upload> = []
  function walk(dir: string) {
    for (const entry of readdirSync(join(folder.source, dir), { withFileTypes: true })) {
      if ([".git", "node_modules", marker].includes(entry.name)) {
        continue
      }
      const path = join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(path)
        continue
      }
      if (!entry.isFile()) {
        throw new Error(`not a regular app file: ${path}`)
      }
      if (/^\.env($|\.)|[.](key|pem)$/.test(entry.name)) {
        throw new Error("keep credentials outside app source")
      }
      const bytes = readFileSync(join(folder.source, path))
      if (path.startsWith("ui/public/")) {
        files.push({ path, content: bytes.toString("base64"), encoding: "base64" })
        continue
      }
      let content = bytes.toString()
      if (!adopted && path === "package.json") {
        const pkg = fields(JSON.parse(content))
        if (!object(pkg.dependencies) || typeof pkg.dependencies.apps !== "string") {
          throw new Error("app needs an apps dependency")
        }
        if (pkg.dependencies.apps !== version) {
          pkg.dependencies.apps = version
          content = JSON.stringify(pkg, null, 2) + "\n"
        }
      }
      if (!adopted && path === "package.ts" && folder.settings) {
        content = `// Generated by \`office apps deploy\` from the ${folder.owner} package's settings in office.ts.
export const settings = ${JSON.stringify(folder.settings, null, 2)};
`
      }
      if (!adopted && path === "office.ts") {
        if (!m.opencode) {
          throw new Error("office.ts needs the OpenCode server")
        }
        const url = new URL(m.opencode.url)
        url.hostname = "host.docker.internal"
        // Keep existing uploads byte-stable, including the generated comments.
        content = `// Generated by \`office apps deploy\` (office.ts's \`opencode.server\`).
export const origin = ${JSON.stringify(url.origin)};

/** The provider's credential host: Executor sends the password only to this host and port. */
export const host = ${JSON.stringify(url.host)};

/** Session folders are under this one. */
export const officeDirectory = ${JSON.stringify(m.dir)};
`
      }
      files.push({ path, content })
    }
  }
  walk("")
  if (!["index.ts", "package.json"].every((path) => files.some((file) => file.path === path))) {
    throw new Error("missing app entry or manifest")
  }
  return files
}

async function matches(api: Request, base: string, app: App, files: Array<Upload>) {
  if (!app.activeVersion) {
    return false
  }
  const source = sourceFiles(await api(`${base}/apps/${encode(app.id)}/source?version=${encode(app.activeVersion)}`))
  const running = new Map(source.map((file) => [file.path, file]))
  return (
    files.length === running.size &&
    files.every((file) => {
      const other = running.get(file.path)
      if (!other) {
        return false
      }
      const bytes = Buffer.from(file.content, file.encoding ?? "utf8")
      if (typeof other.content === "string") {
        return bytes.equals(Buffer.from(other.content, other.encoding ?? "utf8"))
      }
      return (
        bytes.length === other.size &&
        createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex") === other.object
      )
    })
  )
}

function writeFiles(dir: string, files: Array<Upload>) {
  for (const file of files) {
    if (
      file.path.split("/").some((p) => !p || [".", "..", ".git", "node_modules", marker].includes(p)) ||
      file.path.includes("\\") ||
      typeof file.content !== "string" ||
      (file.encoding && file.encoding !== "base64")
    ) {
      throw new Error("invalid app file or unavailable bytes")
    }
    const path = join(dir, file.path)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, Buffer.from(file.content, file.encoding ?? "utf8"), { flag: "wx" })
  }
}

async function typecheck(cfg: Config, state: string, slug: string, version: string, files: Array<Upload>) {
  const framework = Bun.file(join(cfg.modules, "apps/package.json"))
  if (!(await framework.exists()) || fields(await framework.json()).version !== version) {
    throw new Error(`provide screened apps@${version} in ${cfg.modules} before deploying`)
  }
  mkdirSync(state, { recursive: true, mode: 0o700 })
  const dir = mkdtempSync(join(state, "check-"))
  try {
    writeFiles(dir, files)
    symlinkSync(cfg.modules, join(dir, "node_modules"))
    const proc = Bun.spawn(
      [cfg.tsc, "--noEmit", "--strict", "--skipLibCheck", "--module", "nodenext", "--target", "es2022", "index.ts"],
      {
        cwd: dir,
        stdout: "inherit",
        stderr: "inherit",
      },
    )
    if (await proc.exited) {
      throw new Error(`${slug} failed typecheck against apps@${version}; nothing deployed`)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

async function accounts(api: Request, base: string, app: App, installed: Array<App>, m: Vault & { executor?: Config }) {
  const path = (other: App) => `${base}/apps/${encode(other.id)}/accounts/app`
  for (const [name, req] of Object.entries(app.requirements?.accounts ?? {})) {
    if (req.scope !== "app" || (m.executor?.catalogApps.includes(app.slug) && name !== "opencode")) {
      continue
    }
    const valid = (link: Link) =>
      link.requirement === name &&
      (req.provider && link.account.provider
        ? req.provider === link.account.provider
        : name === "opencode" && m.opencode
          ? link.account.label.endsWith(` at host.docker.internal:${new URL(m.opencode.url).port})`)
          : link.account.provider === req.provider)
    if (links(await api(path(app))).some(valid)) {
      continue
    }
    const target = `${path(app)}/${encode(name)}`
    let found: Link | undefined
    if (name === "opencode" && m.opencode) {
      for (const other of installed) {
        if (app.id === other.id || other.requirements?.accounts?.[name]?.scope !== "app") {
          continue
        }
        found = links(await api(path(other))).find(valid)
        if (found) {
          break
        }
      }
    }
    if (found) {
      await api(`${target}/${encode(found.account.id)}`, "PUT")
    } else {
      const { url } = fields(await api(`${target}/connections`, "POST", {}))
      const link = join(m.stateDir, "data/executor/connections", `${app.slug}-${encode(name)}`)
      if (typeof url === "string" && url) {
        atomic(link, url)
      }
      process.stdout.write(
        `${app.slug}: connect ${name} via ${url ? `the private link in ${link}` : "Executor dashboard"}\n`,
      )
    }
  }
}

export default async function (m: Vault & { executor?: Config }, args: Array<string>) {
  const [op, id] = args
  const cfg = m.executor
  if (op === "deploy") { throw new Error("blocked: Executor catalog installs and app dependency deployment") }
  if (!cfg) {
    throw new Error("enable office.executor")
  }
  if (!["setup", "credentials", "rekey", "check", "deploy", "adopt"].includes(op)) {
    throw new Error("usage: office apps setup|credentials|rekey|check|deploy|adopt ID")
  }
  if (op === "credentials" || op === "rekey") {
    const path = join(m.dir, cfg.ownerStore)
    const data = await decrypt(m, path)
    if (!data.password) {
      throw new Error("no stored owner")
    }
    if (op === "rekey") {
      encrypt(m, path, data)
    } else {
      process.stdout.write(id === "--password-only" ? data.password : JSON.stringify(data))
    }
    return
  }
  const { api, base } = await access(m, cfg, op === "setup")
  if (op === "setup") {
    return
  }
  const root = join(m.dir, "executor-apps")
  const folders = localSources(root, cfg)
  const { version } = fields(await api(`${base}/framework/release`))
  if (typeof version !== "string" || !version) {
    throw new Error("invalid framework release")
  }
  const installed = rows(await api(`${base}/apps`)).map(installedApp)
  const existing = (slug: string) => installed.find((app) => app.slug === slug)
  const missing = new Map<string, string>()
  for (const slug of cfg.catalogApps) {
    const catalog = rows(await api(`${base}/catalog?search=${encode(slug)}&limit=100`))
    const pkg = catalog.find((item) => item.id === slug)?.package
    if (typeof pkg !== "string" || !pkg || (existing(slug) && existing(slug)?.copiedFrom?.name !== pkg)) {
      throw new Error(`catalog mismatch for ${slug}`)
    }
    if (!existing(slug)) {
      missing.set(slug, pkg)
    }
  }
  if (op === "adopt") {
    const app = existing(id)
    if (!cfg.catalogApps.includes(id) || !app || folders.has(id)) {
      throw new Error("adopt an installed, selected catalog app without a local copy")
    }
    const files = sourceFiles(await api(`${base}/apps/${encode(app.id)}/source`))
    mkdirSync(root, { recursive: true })
    if (realpathSync(root) !== root || existsSync(join(root, id))) {
      throw new Error("unsafe adoption destination")
    }
    const dir = mkdtempSync(join(root, ".adopt-"))
    try {
      writeFiles(dir, files)
      if (!existsSync(join(dir, "index.ts")) || !existsSync(join(dir, "package.json"))) {
        throw new Error("incomplete catalog app")
      }
      atomic(join(dir, marker), id)
      renameSync(dir, join(root, id))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
    return
  }
  const changed = new Map<string, Array<Upload>>()
  for (const [slug, folder] of folders) {
    const app = existing(slug)
    const mark = join(folder.source, marker)
    const adopted = existsSync(mark) && (await Bun.file(mark).text()).trim() === slug && cfg.catalogApps.includes(slug)
    if (existsSync(mark) && !adopted) {
      throw new Error(`invalid catalog marker for ${slug}`)
    }
    if (!adopted && (cfg.catalogApps.includes(slug) || app?.copiedFrom?.name?.startsWith("@executor.sh/"))) {
      throw new Error(`local app conflicts with catalog app ${slug}`)
    }
    const files = upload(folder, version, adopted, m)
    if (!app || !(await matches(api, base, app, files))) {
      changed.set(slug, files)
    }
  }
  if (op === "check") {
    if (missing.size || changed.size) {
      throw new Error(`pending apps: ${[...missing.keys(), ...changed.keys()].join(", ")}`)
    }
    return
  }
  for (const [slug, files] of changed) {
    await typecheck(cfg, m.stateDir, slug, version, files)
  }
  for (const [slug, pkg] of missing) {
    const app = installedApp(await api(`${base}/apps/install`, "POST", { entry: slug, name: slug }))
    if (app.slug !== slug || app.copiedFrom?.name !== pkg) {
      throw new Error(`unexpected catalog installation ${slug}`)
    }
    installed.push(app)
  }
  for (const [slug, files] of changed) {
    let app = existing(slug)
    if (!app) {
      app = installedApp(await api(`${base}/apps`, "POST", { name: slug, files }))
      installed.push(app)
      if (await matches(api, base, app, files)) {
        continue
      }
    }
    const result = fields(await api(`${base}/apps/${encode(app.id)}/deploy`, "POST", { files }))
    Object.assign(app, installedApp(result.app))
  }
  for (const slug of folders.keys()) {
    const app = existing(slug)
    if (!app) {
      throw new Error(`missing ${slug} after deployment`)
    }
    await accounts(api, base, app, installed, m)
  }
  atomic(
    join(m.dir, ".office/executor/contributed.json"),
    JSON.stringify(Object.entries(cfg.apps).map(([slug, app]) => ({ slug, owner: app.owner }))),
  )
  process.stdout.write(`${changed.size} changed, ${folders.size - changed.size} unchanged, ${missing.size} installed\n`)
}
