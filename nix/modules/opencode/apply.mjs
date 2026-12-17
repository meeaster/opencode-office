import {
  lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync,
  renameSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs"
import { basename, dirname, join } from "node:path"
import { randomUUID } from "node:crypto"

const [file, action] = process.argv.slice(2)
const { plugins, serviceSettings, stateDir, dir, name } = JSON.parse(readFileSync(file, "utf8"))
const checking = action === "check"
const generation = basename(file)
const applied = join(stateDir, "applied")
const target = join(applied, generation)
const current = join(dir, ".office/runtime/settings.json")
const receipt = join(applied, "current.json")
const stat = path => lstatSync(path, { throwIfNoEntry: false })

function directory(path) {
  if (!stat(path) && !checking) {
    directory(dirname(path))
    mkdirSync(path, { mode: 0o700 })
  }
  if (!stat(path)?.isDirectory() || realpathSync(path) !== path)
    { throw new Error("Expected real directory: " + path) }
}

function regular(path) {
  if (!stat(path)?.isFile()) { throw new Error("Expected regular file: " + path) }
  return readFileSync(path, "utf8")
}

function privateFile(path) {
  const info = stat(path)
  if (!info?.isFile() || info.uid !== process.getuid() || info.mode & 0o077)
    { throw new Error("Expected owner-only regular file: " + path) }
  return regular(path)
}

function publish(path, content) {
  if (stat(path)) {
    const previous = privateFile(path)
    if (previous === content) { return }
    if (checking) { throw new Error("Drift at " + path) }
  } else if (checking) { throw new Error("Missing " + path) }
  const tmp = path + "." + randomUUID()
  writeFileSync(tmp, content, { mode: 0o600, flag: "wx" })
  renameSync(tmp, path)
}

function record(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function overlay() {
  const path = join(dir, "office.local.json")
  if (!stat(path)) { return {} }
  const text = privateFile(path)
  try {
    const data = JSON.parse(text)
    if (record(data) && Object.values(data).every(record)) { return data }
  } catch { /* Never quote input from private settings. */ }
  throw new Error("Expected office.local.json to map package names to settings objects")
}

function merge(base, local) {
  if (!record(base) || !record(local)) { return local }
  return { ...base, ...Object.fromEntries(Object.entries(local).map(([k, v]) => [k, merge(base[k], v)])) }
}

directory(applied)
directory(dirname(current))
const local = overlay()
const defaults = { ...serviceSettings, ...Object.fromEntries(Object.entries(plugins).map(([key, plugin]) => [key, plugin.settings])) }
const packages = Object.fromEntries(Object.entries(defaults).map(([key, settings]) =>
  [key, merge(settings, local[key] ?? {})]))
const snapshot = JSON.stringify({ name, generation, packages })
const previous = stat(receipt) && JSON.parse(privateFile(receipt))
if (previous && !/^[a-z0-9]{32}-office-plugins\.json$/.test(previous.generation))
  { throw new Error("Invalid plugin generation receipt") }
if (stat(current) && (!previous || privateFile(current) !== privateFile(join(applied, previous.generation, "settings.json"))))
  { throw new Error("Unowned or changed applied settings: " + current) }

function materialize(root, create) {
  function put(path, data) {
    if (create) { writeFileSync(path, data, { mode: 0o600, flag: "wx" }) }
    else if (privateFile(path) !== data)
      { throw new Error("Retained delivery differs at " + path + "; for private settings changes increment office.opencode.overlayRevision") }
  }
  directory(root)
  put(join(root, "settings.json"), snapshot)
  // Standalone services use the unmodified SDK and start in this generation.
  if (Object.keys(serviceSettings).length) {
    const runtime = join(root, ".office/runtime")
    directory(runtime)
    put(join(root, "package.json"), JSON.stringify({ office: { format: 1 } }))
    put(join(runtime, "settings.json"), snapshot)
  }
  for (const [key, plugin] of Object.entries(plugins)) {
    const folder = join(root, key)
    const assets = join(folder, "package")
    if (create) { mkdirSync(assets, { recursive: true, mode: 0o700 }) }
    directory(assets)
    const binding = { package: key, state: stateDir, root: dir, assets: "applied/" + generation + "/" + key }
    put(join(folder, "settings.json"), JSON.stringify({ root: dir, packages: { [key]: packages[key] } }))
    put(join(folder, "server.js"), "const __officeBinding = " + JSON.stringify(binding) + ";\n" + regular(plugin.bundle))
    for (const [asset, source] of Object.entries(plugin.assets)) {
      const path = join(assets, asset)
      if (!stat(source)) { throw new Error("Missing plugin asset: " + source) }
      if (create) { symlinkSync(source, path) }
      else if (readlinkSync(path) !== source) { throw new Error("Changed plugin asset: " + path) }
    }
  }
}

if (!stat(target) && !checking) {
  const tmp = mkdtempSync(join(applied, ".stage-"))
  try {
    materialize(tmp, true)
    renameSync(tmp, target)
  } finally { if (stat(tmp)) { rmSync(tmp, { recursive: true }) } }
} else { materialize(target, false) }
publish(current, snapshot)
publish(receipt, JSON.stringify({ generation }))
