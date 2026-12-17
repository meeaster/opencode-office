import { file as bunFile, serve, sleep } from "bun"
import { createHash } from "node:crypto"
import { mkdirSync, renameSync, symlinkSync, writeFileSync } from "node:fs"
import assert from "node:assert/strict"

const output = text => process.stdout.write(text + "\n")
const home = process.env.HOME
const { desktop, dir } = await bunFile(process.env.MANIFEST).json()
const { token, port } = await bunFile(desktop.connection).json()
const password = await bunFile(home + "/password").text()
const basic = "Basic " + Buffer.from("opencode:" + password).toString("base64")
const safe = text => {
  if ([password, basic.slice(6), token].some(secret => text.includes(secret))) {throw Error("Credential in response")}
}
const write = (name, text) => writeFileSync(home + "/" + name, text)
const session = { id: "ses_root", title: "Local", location: { directory: dir }, time: { created: 1 },
  tokens: { input: 2, output: 3, cache: { read: 0, write: 0 } } }
write("pid", String(process.pid))
let malformed = false
const json = data => Response.json({ data, password })
const streams = new Set()
const provider = serve({ hostname: "127.0.0.1", port: 4096, fetch(req) {
  if (req.headers.get("authorization") !== basic) {return new Response("", { status: 401 })}
  if (malformed) {return new Response(password)}
  switch (new URL(req.url).pathname) {
    case "/api/info": return Response.json({ pid: process.pid, version: "2.5.1", password })
    case "/api/experimental/session/ses_root/context/usage": return json({
      compactionCount: 0, estimatedTotal: 3, window: { measured: 3, limit: 8192 },
      cache: { session: { input: 1, cacheRead: 2, cacheWrite: 0 } },
      prompt: { source: "live", tools: [], system: [
        { source: "core/model", label: "Model", chars: 12, tokens: 3, text: "Fixture text" },
      ] },
      buckets: [], steps: [],
    })
    case "/api/experimental/session/ses_root/context/raw": return json({ parts: [{ slot: "system", category: "core", tokens: 3 }] })
    case "/api/session/ses_outside": return json({ ...session, id: "ses_outside", location: { directory: "/elsewhere" } })
    case "/api/experimental/session/ses_root/instructions/entries":
    case "/api/session/ses_root/message":
    case "/api/plugin":
    case "/api/mcp":
    case "/api/skill": return json([])
    case "/api/session/active": return json({ ses_root: { type: "running" } })
    case "/api/session/ses_root": return json(session)
    case "/api/session": return json([session, { ...session, id: "ses_outside", location: { directory: "/elsewhere" } }])
    case "/api/debug/location": return Response.json([])
    case "/api/experimental/automation":
    case "/api/experimental/job": return json([])
    case "/api/event": return new Response(new ReadableStream({
      start(c) {
        streams.add(c)
        req.signal.addEventListener("abort", () => streams.delete(c))
        c.enqueue(new TextEncoder().encode(": connected\n\n"))
      },
    }), { headers: { "Content-Type": "text/event-stream" } })
    default: return new Response("", { status: 404 })
  }
} })
const url = "http://127.0.0.1:" + port
async function request(path, status = 200, headers = {}, method = "GET") {
  const res = await fetch(url + path, { method, headers: { authorization: "Bearer " + token, ...headers }, signal: AbortSignal.timeout(15_000) })
  const text = await res.text()
  safe(text)
  assert.equal(res.status, status, `${path}: expected ${status}, got ${res.status}`)
  return JSON.parse(text)
}
const routes = {
  github: "/pulls?state=all", atlassian: "/active", opencode: "/snapshot",
  cron: "/score", workflows: "/", knowledge: "/library",
}
for (const [owner, route] of Object.entries(routes)) {
  const path = "/api/" + owner + route
  await request(path, 401, { authorization: "" })
  await request(path, 403, { origin: "https://example.invalid" })
  await request(path, 403, { host: "example.invalid" })
  await request(path, 405, {}, "POST")
  await request("/api/" + owner + "/missing", 404)
  output(`PASS: ${owner} 401, Origin/Host 403, POST 405, unknown route 404`)
}
const get = id => request("/api/" + id + routes[id])
const github = await get("github")
assert.equal(github.status, "ok")
assert.equal(github.viewer.login, "tester")
assert.deepEqual(github.value.rows, [])
await request("/api/github/pulls?state=bad", 400)
output("PASS: GitHub GraphQL viewer and pull list")
const jira = await get("atlassian")
assert.equal(jira.boards[0].groups[0].sprint, "One")
assert.equal(jira.viewer.length, 64)
await request("/api/atlassian/issue?key=bad", 400)
output("PASS: Jira board and sprint")
const score = (await get("cron")).jobs[0]
assert.equal(score.check.status, "Matches")
assert.deepEqual(score.due, [420])
assert.equal(score.record.status, "Exited")
output("PASS: real systemd calendar, installed unit and fixture journal")
const snapshot = await get("opencode")
assert.equal(snapshot.state, "verified")
assert.equal(snapshot.sessions.rows[0].title, "Local")
assert.deepEqual(snapshot.automations.rows, [])
assert.equal((await request("/api/opencode/activity")).sessions.rows[0].id, session.id)
const context = await request("/api/opencode/context/sessions")
assert.deepEqual(context.sessions.map(s => s.id), [session.id])
await request("/api/opencode/context/ses_outside", 404)
const base = "/api/opencode/context/ses_root"
const summary = await request(base)
assert.equal(summary.estimate.total, 3)
const sections = await request(base + "/sections")
assert.ok(!JSON.stringify([summary, sections]).includes("Fixture text"))
const detail = await request(base + "/sections/" + sections.system[0].id)
assert.equal(detail.text, "Fixture text")
output("PASS: authenticated OpenCode snapshot, activity, office-scoped context, summary, index and detail")
for (const path of ["workflows/demo/skill", "knowledge/articles", "knowledge/sources"])
  {mkdirSync(dir + "/" + path, { recursive: true })}
const article = dir + "/knowledge/articles/test.md"
const config = dir + "/workflows/demo/config.json"
writeFileSync(article, "# Test\n\nBody")
writeFileSync(dir + "/knowledge/sources/item.md", "# Source\n\nProof")
symlinkSync(home + "/password", dir + "/knowledge/sources/private.md")
assert.ok((await get("knowledge")).items.some(i => i.title === "Test" && i.sections[0].body.includes("Body")))
assert.ok((await request("/api/knowledge/record?path=sources/item.md")).sections[0].body.includes("Proof"))
await request("/api/knowledge/record?path=sources/private.md", 404)
assert.deepEqual((await request("/api/knowledge/review")).windows, [])
output("PASS: knowledge library, source, review and symlink refusal")
writeFileSync(dir + "/workflows/demo/skill/SKILL.md", "---\nname: Demo\n---\n" + password)
writeFileSync(config, JSON.stringify({ nested: { apiKey: password } }))
const runs = dir + "/workflows/demo/runs"
mkdirSync(runs)
const run = {
  version: 1, runId: "r1", workflow: "demo", sessionId: session.id, status: "completed",
  startedAt: "2026-01-01T00:00:00.000Z", finishedAt: "2026-01-01T00:00:01.000Z", durationMs: 1000,
  summary: {}, capture: {}, revision: {}, byModel: [], byRole: [], executions: [], requests: [],
  tools: [], rates: [], compactions: [],
}
writeFileSync(runs + "/2026-01-01T00-00-00.000Z_r1.json", JSON.stringify(run))
const demo = (await get("workflows")).workflows[0]
assert.equal(demo.name, "Demo")
assert.equal(demo.latest.runId, "r1")
assert.deepEqual(await request("/api/workflows/demo/runs/r1"), { ...run, workflowName: "Demo" })
assert.equal((await request("/api/workflows/demo")).config.nested.apiKey, "[redacted]")
output("PASS: workflow list, document redaction and no skill body")
for (let i = 0; i < 2; i++) {
  const stream = await fetch(url + "/events", { headers: { authorization: "Bearer " + token }, signal: AbortSignal.timeout(12_000) })
  assert.equal(stream.status, 200)
  const reader = stream.body.getReader()
  const owners = new Set()
  let pending = "", ready = false
  while (owners.size !== 4) {
    const chunk = await reader.read()
    assert.ok(!chunk.done)
    pending += new TextDecoder().decode(chunk.value)
    safe(pending)
    const lines = pending.split("\n")
    pending = lines.pop()
    for (const line of lines.filter(l => l.startsWith("data: "))) {
      const event = JSON.parse(line.slice(6))
      if (event.ready) {
        assert.deepEqual(event.ready, ["cron", "knowledge", "opencode", "workflows"])
        ready = true
        await get("opencode")
        for (let n = 0; n < 100 && !streams.size; n++) {await sleep(20)}
        await sleep(350)
        writeFileSync(article, "# Test\n\n" + i)
        writeFileSync(dir + "/workflows/demo/journal.md", String(i))
        write(".config/systemd/user/office-personal-job-test.fixture", String(i))
        for (const c of streams) {c.enqueue(new TextEncoder().encode('data: {"type":"session.status"}\n\n'))}
      } else if (event.keys.includes({ cron: "score", knowledge: "library", opencode: "activity", workflows: "demo/documents" }[event.owner]))
        {owners.add(event.owner)}
    }
  }
  assert.ok(ready)
  await reader.cancel()
}
output("PASS: both connections receive four live owners and scoped invalidations")
write("mode", "malformed")
malformed = true
assert.equal((await get("github")).reason, "unavailable")
await request("/api/atlassian/active", 503)
await request("/api/cron/score", 422)
assert.equal((await get("opencode")).state, "unverified")
writeFileSync(config, "{" + password)
await request("/api/workflows/demo", 500)
const review = home + "/.local/state/knowledge-maintenance/" + createHash("sha256").update(dir).digest("hex").slice(0, 20)
mkdirSync(review, { recursive: true })
writeFileSync(review + "/review.sqlite", password)
assert.match((await request("/api/knowledge/review")).error, /Cannot read/)
await request("/api/knowledge/record?path=../password", 404)
output("PASS: malformed providers, bad workflow JSON and traversal blocked")
write("mode", "unavailable")
await provider.stop(true)
assert.equal((await get("github")).status, "blocked")
await request("/api/atlassian/active", 503)
await request("/api/cron/score", 422)
await request("/api/opencode/context/sessions", 503)
for (const folder of ["knowledge", "workflows"]) {renameSync(dir + "/" + folder, dir + "/" + folder + ".old")}
await request("/api/knowledge/library", 404)
assert.deepEqual((await get("workflows")).workflows, [])
output("PASS: unavailable tools, server and libraries; no credentials in replies")
