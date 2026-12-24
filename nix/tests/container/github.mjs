// The harness's api.github.com: boot.sh points the name here, so no client under
// test knows. GitHub's anonymous quota is 60 requests an hour, so successful
// GET responses are saved and replayed to every scenario on this store.
import { createHash } from "node:crypto"
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { request } from "node:https"

const [upstream, saved, maxAge, ready] = process.argv.slice(2)
mkdirSync(saved, { recursive: true })
const age = file => { try { return Date.now() - statSync(file).mtimeMs } catch { return Infinity } }

function forward(method, path, headers) {
  return new Promise((resolve, reject) => {
    const call = request({ host: upstream, servername: "api.github.com", method, path, headers, timeout: 25_000 }, response => {
      const chunks = []
      response.on("data", chunk => chunks.push(chunk)).on("error", reject).on("end", () =>
        resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks) }))
    })
    call.on("timeout", () => call.destroy(new Error("timed out"))).on("error", reject).end()
  })
}

// One request per URL across the containers sharing the directory.
async function lock(file) {
  for (;;) {
    try { return writeFileSync(file, "", { flag: "wx" }) } catch (error) { if (error.code !== "EEXIST") { throw error } }
    const held = age(file) // Left by a killed container.
    if (held > 30_000 && held < Infinity) { rmSync(file, { force: true }) }
    await Bun.sleep(100)
  }
}

async function answer(method, path, headers) {
  const url = "https://api.github.com" + path
  if (method !== "GET" || headers.authorization) { return forward(method, path, headers) }
  const file = saved + "/" + createHash("sha256").update(url + "\n" + (headers.accept ?? "")).digest("hex")
  await lock(file + ".lock")
  try {
    const old = age(file)
    if (old < Number(maxAge) * 1000) {
      const copy = JSON.parse(readFileSync(file, "utf8"))
      console.error(`github: saved ${Math.round(old / 60_000)}m ago ${url}`)
      return { ...copy, body: Buffer.from(copy.body, "base64") }
    }
    const response = await forward(method, path, headers)
    console.error(`github: fetched ${response.status} ${url}`)
    const left = response.headers["x-ratelimit-remaining"]
    if (response.status === 429 || (response.status === 403 && left === "0")) {
      const reset = Number(response.headers["x-ratelimit-reset"]) * 1000
      const wait = Number(response.headers["retry-after"]) * 1000
      const until = reset || (wait && Date.now() + wait)
      console.error(`GITHUB API LIMIT REACHED (anonymous, 60 an hour): retry after ${until ? new Date(until).toISOString() : "an unstated time"}; ${url}`)
    }
    if (response.status === 200) {
      const kept = Object.fromEntries(Object.entries(response.headers).filter(([name]) => !name.startsWith("x-ratelimit-")))
      writeFileSync(file + ".new", JSON.stringify({ status: 200, headers: kept, body: response.body.toString("base64") }))
      renameSync(file + ".new", file)
    }
    return response
  } finally {
    rmSync(file + ".lock", { force: true })
  }
}

Bun.serve({
  hostname: "127.0.0.1", port: 443, idleTimeout: 60,
  tls: { key: Bun.file(ready + "/key"), cert: Bun.file(ready + "/cert") },
  async fetch(incoming) {
    const { pathname, search } = new URL(incoming.url)
    const headers = Object.fromEntries(incoming.headers)
    for (const name of ["host", "connection", "accept-encoding"]) { delete headers[name] }
    headers.host = "api.github.com"
    try {
      const response = await answer(incoming.method, pathname + search, headers)
      const sent = new Headers()
      for (const [name, value] of Object.entries(response.headers)) {
        if (!["connection", "transfer-encoding", "content-length"].includes(name)) { sent.set(name, String(value)) }
      }
      return new Response(response.status === 204 || response.status === 304 ? null : response.body, { status: response.status, headers: sent })
    } catch (error) {
      console.error(`github: unreachable ${pathname}: ${error.message}`)
      return new Response("api.github.com is unreachable from the test harness", { status: 502 })
    }
  },
})
writeFileSync(ready + "/listening", "")
