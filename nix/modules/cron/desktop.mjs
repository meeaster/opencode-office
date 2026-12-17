import { spawn } from "bun"
import { readFileSync, readdirSync, existsSync, watch } from "node:fs"
import { join } from "node:path"
import settings from "./settings.json"

const day = 86_400_000
const start = "7d4958e842da4a758f6c1cdc7b36dcc5"
const success = "39f53479d3a045ac8e11786248231fbf"
const failed = "be02cf6855d2428ba40df7e9d022f03d"
const matches = ["_COMM=systemd", ...[start, success, failed].map(id => "MESSAGE_ID=" + id)]
const units = office => Object.keys(settings.jobs).map(id => "office-" + office.name + "-job-" + id)

async function read(bin, ...args) {
  const p = spawn([settings.systemd + "/bin/" + bin, ...args], {
    env: { ...process.env, LC_ALL: "C", SYSTEMD_COLORS: "0" },
    stdin: "ignore", stderr: "ignore", stdout: "pipe", timeout: 15_000,
  })
  const [text, code] = await Promise.all([p.stdout.text(), p.exited])
  if (code) {throw Error("systemd unavailable")}
  return text
}

// Let systemd interpret native OnCalendar, including local time and weekdays.
// Bound dense schedules: the page displays minute slots, not individual seconds.
async function minutes(schedule, today) {
  const due = new Set()
  for (let count = 2; count <= 8192; count *= 4) {
    const text = await read("systemd-analyze", "calendar", "--base-time=@" + (today / 1000 - 1),
      "--iterations=" + count, "--", schedule)
    const stamps = [...text.matchAll(/(?:Next elapse|Iter\. #\d+|\(in UTC\)):\s+\w+ (\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d)(?:\.\d+)? UTC/g)]
    for (const [, date, time] of stamps) {
      const m = (Date.parse(date + "T" + time + "Z") - today) / 60_000
      if (m >= 1440) {return [...due]}
      if (m >= 0) {due.add(Math.floor(m))}
    }
    if (!stamps.length && !text.includes("never")) {throw Error("Invalid calendar")}
    if (stamps.length < count) {return [...due]}
  }
  throw Error("Too many firings")
}

function activity(text, live, now) {
  const starts = new Map(), records = new Map()
  for (const line of text.trim().split("\n").filter(Boolean)) {
    const { USER_UNIT: unit, USER_INVOCATION_ID: invocation, MESSAGE_ID: id, __REALTIME_TIMESTAMP: stamp } = JSON.parse(line)
    const time = Number(stamp) / 1000
    if (!/^[a-f0-9]{32}$/.test(invocation) || !(time <= now && time >= now - now % day)) {continue}
    if (id === start) {
      starts.set(unit, { invocation, begin: time })
      records.delete(unit)
      const state = live.get(unit)
      if (state?.InvocationID === invocation && state.ActiveState === "activating" && Number(state.MainPID) > 0)
        {records.set(unit, { invocation, begin: time, end: now, status: "Running" })}
    } else if (id === success || id === failed) {
      const previous = starts.get(unit)
      if (previous?.invocation === invocation && previous.begin <= time) {
        records.set(unit, { ...previous, end: time, status: id === success ? "Exited" : "Failed" })
        starts.delete(unit)
      }
    }
  }
  return records
}

async function score(office) {
  const now = Date.now(), today = now - now % day, date = new Date(now)
  const wanted = units(office).flatMap(name => [name + ".timer", name + ".service"])
  const output = await read("systemctl", "--user", "show", "--no-pager",
    "--property=Id,ActiveState,InvocationID,MainPID,FragmentPath", ...wanted)
  const live = new Map()
  for (const block of output.trim().split(/\n\n+/)) {
    const fields = Object.fromEntries(block.split("\n").map(line => line.split(/=(.*)/)))
    if (!fields.Id || !fields.ActiveState) {throw Error("Invalid unit")}
    live.set(fields.Id, fields)
  }
  const journal = await read("journalctl", "--user", "--no-pager", "-q", "-o", "json",
    "--output-fields=USER_UNIT,USER_INVOCATION_ID,MESSAGE_ID", "--since", "@" + today / 1000, "-n", "4096",
    ...matches, ...units(office).map(name => "USER_UNIT=" + name + ".service")).catch(() => "")
  const records = activity(journal, live, now)
  const dir = settings.units
  const unwanted = readdirSync(dir).filter(file => file.startsWith("office-" + office.name + "-job-") &&
    /\.(service|timer)$/.test(file) && !wanted.includes(file))
  const jobs = []
  for (const [id, schedule] of Object.entries(settings.jobs)) {
    const name = "office-" + office.name + "-job-" + id
    const timer = name + ".timer", service = name + ".service"
    const timerFile = join(dir, timer)
    const text = existsSync(timerFile) ? readFileSync(timerFile, "utf8") : ""
    const installed = /^OnCalendar=(.+)$/m.exec(text)?.[1]
    const persistent = /^Persistent=true$/m.test(text)
    const present = existsSync(join(dir, service))
    const foreign = [timer, service].some(file => {
      const path = live.get(file)?.FragmentPath
      return path && path !== join(dir, file)
    })
    const active = live.get(timer)?.ActiveState
    const status = foreign ? "Unknown" : !text ? "Missing timer" : !present ? "Missing service" :
      !active ? "Unknown" : active !== "active" ? "Inactive" : installed !== schedule ? "Schedule differs" :
      !persistent ? "Not persistent" : "Matches"
    const due = await minutes(schedule, today)
    const effectiveTime = due.length === 1 ? due[0] : undefined
    jobs.push({ id, schedule, calendar: schedule, service, due, effectiveTime, override: false,
      record: foreign ? undefined : records.get(service),
      check: { status, installed, installedTime: installed === schedule ? effectiveTime : undefined,
        persistent, service: present, timer: !!text, active: active === "active" } })
  }
  return { source: "Desktop generation", date: date.toISOString().slice(0, 10),
    title: date.toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long", timeZone: "UTC" }),
    asOf: date.toISOString().slice(11, 19), jobs, unwanted }
}
export async function handle({ office, request, path }) {
  if (path !== "/score" || new URL(request.url).search) {return Response.json({ error: "Not found" }, { status: 404 })}
  try { return Response.json(await score(office), { headers: { "Cache-Control": "no-store" } }) }
  catch { return Response.json({ error: "Schedule unavailable" }, { status: 422 }) }
}
export function events({ office, invalidate }) {
  const changed = () => invalidate("score")
  const midnight = () => setTimeout(() => { changed(); midnight() }, day - Date.now() % day)
  midnight()
  try {
    watch(settings.units, (_, file) => {
      if (file?.startsWith("office-" + office.name + "-job-")) {changed()}
    }).on("error", changed)
  } catch { changed() }
  async function journal() {
    const p = spawn([settings.systemd + "/bin/journalctl", "--user", "--follow", "-n", "0", "-q", "-o", "json",
      "--output-fields=USER_UNIT", ...matches, ...units(office).map(name => "USER_UNIT=" + name + ".service")],
      { stdin: "ignore", stderr: "ignore", stdout: "pipe" })
    for await (const _chunk of p.stdout) {changed()}
    await p.exited
  }
  const follow = () => void journal().catch(() => {}).finally(() => setTimeout(follow, 5000))
  follow()
}
