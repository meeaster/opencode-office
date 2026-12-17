import { file as bunFile, serve } from "bun"
import { randomBytes } from "node:crypto"
import { lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"
import { pathToFileURL } from "node:url"

const config = await bunFile(process.argv[2]).json()
const { office, port, connection, tools } = config
const host = `127.0.0.1:${port}`
const directory = dirname(connection)
mkdirSync(directory, { recursive: true, mode: 0o700 })
function privatePath(path, folder) {
  const info = lstatSync(path, { throwIfNoEntry: false })
  if (!info && !folder) { return false }
  if (!info || !(folder ? info.isDirectory() : info.isFile()) ||
      info.uid !== process.getuid() || (info.mode & 0o077)) {
    throw new Error(`Desktop needs an owner-only ${folder ? "directory" : "file"}: ${path}`)
  }
  return true
}
privatePath(directory, true)
function readToken() {
  if (!privatePath(connection, false)) { return randomBytes(32).toString("hex") }
  let previous
  try { previous = JSON.parse(readFileSync(connection, "utf8")) } catch { throw new Error("Invalid desktop connection") }
  if (previous.office !== office.name || !/^[0-9a-f]{64}$/.test(previous.token)) {
    throw new Error("Invalid desktop connection or different office owner")
  }
  return previous.token
}
const token = readToken()
const handlers = new Map()
const clients = new Set()
const encoder = new TextEncoder()
const event = value => encoder.encode(`data: ${JSON.stringify(value)}\n\n`)
function publish(bytes) {
  for (const client of clients) {
    if (client.desiredSize > 0) { client.enqueue(bytes) }
    else { clients.delete(client); client.close() }
  }
}
const live = []
for (const [owner, file] of Object.entries(config.apis)) {
  const api = await import(pathToFileURL(file).href)
  if (typeof api.handle !== "function") { throw new Error(`Missing Desktop handler: ${owner}`) }
  handlers.set(owner, api.handle)
  if (api.events) {
    live.push(owner)
    const keys = new Set()
    let timer
    api.events({ office, tools, invalidate(key = "") {
      if (!clients.size || keys.has("")) { return }
      if (!key || key.length > 512 || keys.size >= 32) { keys.clear(); keys.add("") }
      else { keys.add(key) }
      timer ??= setTimeout(() => {
        publish(event({ owner, keys: keys.has("") ? [] : [...keys] }))
        keys.clear()
        timer = undefined
      }, 150)
    } })
  }
}
setInterval(() => publish(encoder.encode(": keep-alive\n\n")), 20_000).unref()
function events(signal) {
  let client
  function remove() {
    signal.removeEventListener("abort", remove)
    clients.delete(client)
  }
  return new Response(new ReadableStream({
    start(controller) {
      client = controller
      clients.add(client)
      signal.addEventListener("abort", remove, { once: true })
      controller.enqueue(event({ ready: live }))
    },
    cancel: remove,
  }, { highWaterMark: 8 }), { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-store" } })
}
const failure = (status, error) => Response.json({ error }, { status })
serve({
  hostname: "127.0.0.1", port, development: false, idleTimeout: 60,
  fetch(request) {
    const origin = request.headers.get("origin")
    if (request.headers.get("host") !== host || (origin !== null && origin !== `http://${host}`)) {
      return failure(403, "Forbidden")
    }
    const { pathname } = new URL(request.url)
    if (request.method === "GET" && pathname === "/health") {
      return Response.json({ office: office.name, launcher: process.pid, generation: process.argv[2] })
    }
    if (request.headers.get("authorization") !== `Bearer ${token}`) { return failure(401, "Unauthorized") }
    if (request.method !== "GET") {
      return Response.json({ error: "Desktop is read-only" }, { status: 405, headers: { Allow: "GET" } })
    }
    if (pathname === "/events") { return events(request.signal) }
    const match = /^\/api\/([^/]+)(\/.*)?$/.exec(pathname)
    const handle = match && handlers.get(match[1])
    if (!handle) { return failure(404, "Not found") }
    return handle({ office, tools, request, path: match[2] ?? "/" })
  },
  error() { return failure(500, "Desktop API request failed") },
})
// Publish only after binding: a second process cannot redirect the installed app.
const next = `${connection}.${process.pid}`
writeFileSync(next, JSON.stringify({ office: office.name, port, token }), { flag: "wx", mode: 0o600 })
renameSync(next, connection)
