import { randomBytes } from "node:crypto"
import { existsSync } from "node:fs"
import { join } from "node:path"
import { secret } from "../runtime.ts"
import { atomic, decrypt, encrypt } from "./secrets.ts"
import type { Vault } from "./secrets.ts"

interface Config {
  port: number
  ownerStore: string
  catalogApps: Array<string>
}
interface App {
  id: string
  slug: string
  copiedFrom?: { name: string }
}
type Request = (path: string, method?: string, data?: unknown) => Promise<ResponseFields | Array<ResponseFields> | null>
const encode = encodeURIComponent

const refused = new Error("Executor authorization refused")

interface ResponseFields {
  id?: unknown
  name?: unknown
  slug?: unknown
  copiedFrom?: unknown
  organization?: unknown
  setup?: unknown
  key?: unknown
  package?: unknown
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

export default async function (m: Vault & { executor?: Config }, args: Array<string>) {
  const [op, flag] = args
  const cfg = m.executor
  if (op === "deploy") { throw new Error("blocked: Executor catalog installs and app dependency deployment") }
  if (!cfg) {
    throw new Error("enable office.executor")
  }
  const passwordOnly = op === "credentials" && flag === "--password-only"
  if (!["setup", "credentials", "rekey", "check"].includes(op) || args.length !== (passwordOnly ? 2 : 1)) {
    throw new Error("usage: office apps setup|credentials [--password-only]|rekey|check")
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
      process.stdout.write(passwordOnly ? data.password : JSON.stringify(data))
    }
    return
  }
  const { api, base } = await access(m, cfg, op === "setup")
  if (op === "setup") {
    return
  }
  const installed = rows(await api(`${base}/apps`)).map(installedApp)
  const missing: Array<string> = []
  for (const slug of cfg.catalogApps) {
    const catalog = rows(await api(`${base}/catalog?search=${encode(slug)}&limit=100`))
    const pkg = catalog.find((item) => item.id === slug)?.package
    const app = installed.find((item) => item.slug === slug)
    if (typeof pkg !== "string" || !pkg || (app && app.copiedFrom?.name !== pkg)) {
      throw new Error(`catalog mismatch for ${slug}`)
    }
    if (!app) {
      missing.push(slug)
    }
  }
  if (missing.length) {
    throw new Error(`pending apps: ${missing.join(", ")}`)
  }
}
