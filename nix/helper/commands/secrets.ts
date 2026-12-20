import { randomBytes } from "node:crypto"
import { existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { basename, dirname, join, resolve } from "node:path"
import { secret } from "../runtime.ts"
import type { Manifest } from "../runtime.ts"

type Entry = { generate: "hex" | "base64" | null; prefix: string; bytes: number; file: boolean; pattern: string }
export interface Vault extends Manifest {
  secretStore?: { directory?: string; entries: Record<string, Entry>; identity: string; recipients: Array<string> }
}

export function atomic(path: string, data: string | Buffer) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const temp = `${path}.${crypto.randomUUID()}`
  writeFileSync(temp, data, { mode: 0o600, flag: "wx" })
  renameSync(temp, path)
}

function canonical(path: string): string {
  const absolute = resolve(path)
  return existsSync(absolute) ? realpathSync(absolute) : join(canonical(dirname(absolute)), basename(absolute))
}

function config(m: Vault) {
  const cfg = m.secretStore
  if (!cfg) {
    throw new Error("enable office.secretStore")
  }
  const key = canonical(cfg.identity)
  for (const root of [m.dir, m.stateDir, "/nix/store"]) {
    if (key === canonical(root) || key.startsWith(`${canonical(root)}/`)) {
      throw new Error("age identity must be outside workspace, state and store")
    }
  }
  return cfg
}

function run(m: Vault, args: Array<string>, input = "") {
  const result = Bun.spawnSync(args, {
    cwd: "/",
    env: { SOPS_AGE_KEY_FILE: config(m).identity, HOME: "/nonexistent" },
    stdin: Buffer.from(input),
    stderr: "ignore",
    stdout: "pipe",
  })
  if (!result.success) {
    throw new Error(`failed ${args[0]} ${args[1]}: check the private age identity and encrypted store`)
  }
  return result.stdout.toString()
}

function recipient(m: Vault) {
  const { identity } = config(m)
  const st = lstatSync(identity)
  if (!st.isFile() || st.uid !== process.getuid?.() || st.mode & 0o077) {
    throw new Error("expected private age identity (mode 600)")
  }
  return run(m, [m.tools.age.bins["age-keygen"], "-y", identity]).trim()
}

function crypt(m: Vault, op: "encrypt" | "decrypt", text: string) {
  const key = recipient(m)
  const recipients = config(m).recipients
  const args = op === "encrypt" ? ["--age", (recipients.length ? recipients : [key]).join(",")] : []
  return run(
    m,
    [
      m.tools.sops.bins.sops,
      op,
      "--filename-override",
      "values.json",
      "--input-type",
      "json",
      "--output-type",
      "json",
      ...args,
    ],
    text,
  )
}

function plain(text: string) {
  const result: unknown = JSON.parse(text)
  if (!strings(result)) {
    throw new Error("invalid decrypted object")
  }
  return result
}

export function strings(data: unknown): data is Record<string, string> {
  return (
    typeof data === "object" &&
    data !== null &&
    !Array.isArray(data) &&
    Object.values(data).every((item) => typeof item === "string")
  )
}

export async function decrypt(m: Vault, path: string): Promise<Record<string, string>> {
  if (!existsSync(path)) {
    return {}
  }
  try {
    return plain(crypt(m, "decrypt", await Bun.file(path).text()))
  } catch {
    throw new Error(`cannot decrypt ${path}; check the age identity and recipients`)
  }
}

export function encrypt(m: Vault, path: string, values: Record<string, string>) {
  const text = crypt(m, "encrypt", JSON.stringify(values))
  const checked = plain(crypt(m, "decrypt", text))
  if (!Object.entries(values).every(([k, v]) => checked[k] === v)) {
    throw new Error("SOPS verification failed")
  }
  atomic(path, text)
}

function entry(m: Vault, key: string) {
  const e = config(m).entries[key]
  if (!e) {
    throw new Error(`undeclared secret ${key}`)
  }
  return e
}

function location(m: Vault, key: string) {
  if (!/^[a-z0-9][a-z0-9-]*\.[A-Z][A-Z0-9_]*$/.test(key)) {
    throw new Error("expected owner.NAME")
  }
  const [owner, name] = key.split(".")
  return { name, path: join(m.dir, config(m).directory ?? "secrets/provided", `${owner}.enc.json`) }
}

export async function value(m: Vault, key: string) {
  const { name, path } = location(m, key)
  const e = entry(m, key)
  if (e.generate) {
    const file = join(m.stateDir, "secrets/generated", key)
    if (!existsSync(file)) {
      atomic(file, e.prefix + randomBytes(e.bytes).toString(e.generate))
    }
    return secret(file)
  }
  const stored = (await decrypt(m, path))[name]
  if (!stored || !new RegExp(e.pattern).test(stored)) {
    throw new Error(`missing or invalid ${key}; run office secrets set ${key}`)
  }
  return stored
}

export async function materialize(m: Vault, clear = false) {
  const folder = join(m.stateDir, "secrets/files")
  const keep = new Set<string>()
  if (!clear) {
    for (const [key, e] of Object.entries(m.secretStore?.entries ?? {})) {
      if (!e.file) {
        continue
      }
      atomic(join(folder, key), await value(m, key))
      keep.add(key)
    }
  }
  if (existsSync(folder)) {
    for (const name of readdirSync(folder)) {
      if (!keep.has(name)) {
        rmSync(join(folder, name))
      }
    }
  }
}

async function input() {
  if (!process.stdin.isTTY) {
    return (await Bun.stdin.text()).replace(/\r?\n$/, "")
  }
  const child = Bun.spawn(["bash", "-c", 'IFS= read -rsp "Secret: " v && printf %s "$v"'], {
    stdin: "inherit",
    stdout: "pipe",
    stderr: "inherit",
  })
  const text = await new Response(child.stdout).text()
  process.stderr.write("\n")
  if (await child.exited) {
    throw new Error("cancelled")
  }
  return text
}

export default async function (m: Vault, args: Array<string>) {
  const [op, owner, name] = args
  if (op === "clear") {
    return materialize(m, true)
  }
  const cfg = config(m)
  if (op === "init") {
    if (!existsSync(cfg.identity)) {
      mkdirSync(dirname(cfg.identity), { recursive: true, mode: 0o700 })
      run(m, [m.tools.age.bins["age-keygen"], "-pq=false", "-o", cfg.identity])
    }
    process.stdout.write(recipient(m) + "\n")
    return
  }
  if (op === "apply") {
    return materialize(m)
  }
  if (op === "list") {
    for (const [key, e] of Object.entries(cfg.entries)) {
      process.stdout.write(`${key} ${e.generate ? "generated" : "provided"}\n`)
    }
    return
  }
  if (op === "decrypt") {
    if (!owner || name || !/\.(json|ya?ml)$/.test(owner) || owner.startsWith("/") || owner.split("/").includes("..")) {
      throw new Error("usage: office secrets decrypt relative/file.enc.json")
    }
    const path = canonical(join(m.dir, owner))
    if (!path.startsWith(canonical(m.dir) + "/")) {
      throw new Error("encrypted file must be inside the workspace")
    }
    recipient(m)
    process.stdout.write(run(m, [m.tools.sops.bins.sops, "decrypt", "--output-type", "json", path]))
    return
  }
  if (!["set", "get", "remove", "rekey"].includes(op) || !owner || args.length > 3) {
    throw new Error("usage: office secrets init|apply|clear|list|set|get|remove|decrypt|rekey [owner.NAME]")
  }
  const key = name ? `${owner}.${name}` : owner
  const loc = location(m, key)
  if (op === "get") {
    process.stdout.write(await value(m, key))
    return
  }
  const e = op === "remove" ? cfg.entries[key] : entry(m, key)
  if (e?.generate) {
    throw new Error(`${key} is generated; do not replace persistent service credentials`)
  }
  const values = await decrypt(m, loc.path)
  if (op === "set") {
    const text = await input()
    if (!text || /[\r\n\0]/.test(text) || !new RegExp(entry(m, key).pattern).test(text)) {
      throw new Error(`invalid ${key}`)
    }
    values[loc.name] = text
  } else {
    if (!Object.hasOwn(values, loc.name)) {
      throw new Error(`${key} not stored`)
    }
    if (op === "remove") {
      delete values[loc.name]
    }
  }
  if (Object.keys(values).length) {
    encrypt(m, loc.path, values)
  } else {
    rmSync(loc.path)
  }
  const file = join(m.stateDir, "secrets/files", key)
  if (op === "remove") {
    rmSync(file, { force: true })
  } else if (e?.file) {
    atomic(file, values[loc.name])
  }
}
