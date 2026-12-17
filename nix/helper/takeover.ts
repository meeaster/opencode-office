import { readFileSync, readdirSync, readlinkSync, realpathSync } from "node:fs"
import type { Server } from "./runtime.ts"
import { observe } from "./runtime.ts"

function groups(pid: number) {
  const lines = readFileSync(`/proc/${pid}/cgroup`, "utf8").split("\n")
  const paths = lines.filter(line => /^(0:|\d+:name=systemd):\//.test(line))
  if (!paths.length) { throw new Error(`unknown systemd ownership: PID ${pid}`) }
  return paths.flatMap(path => path.split("/"))
}

export function protectCaller(pid: number, unit?: string, invocation?: string) {
  if (pid <= 1) { return }
  if ((invocation && process.env.INVOCATION_ID === invocation) || (unit && groups(process.pid).includes(unit))) {
    throw new Error("refusing to restart the calling service")
  }
  for (let parent = process.ppid; parent > 1;) {
    if (pid === parent) { throw new Error("refusing to stop the calling server") }
    const stat = readFileSync(`/proc/${parent}/stat`, "utf8")
    parent = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1])
  }
}

// Establish socket ownership before sending a credential or trusting an API-supplied PID.
function listener(server: Server & { executable?: string }) {
  const port = Number(new URL(server.url).port || 80)
  const sockets = readFileSync("/proc/net/tcp", "utf8").trim().split("\n").slice(1)
    .map(line => line.trim().split(/\s+/))
    .filter(row => row[3] === "0A" && ["0100007F", "00000000"].includes(row[1].split(":")[0]) &&
      Number.parseInt(row[1].split(":")[1], 16) === port)
  if (!sockets.length) { return }
  if (sockets.length === 1 && server.executable) {
    const exe = realpathSync(server.executable)
    for (const pid of readdirSync("/proc").filter(id => /^\d+$/.test(id))) {
      try {
        if (readlinkSync(`/proc/${pid}/exe`) !== exe) { continue }
        for (const fd of readdirSync(`/proc/${pid}/fd`)) {
          if (readlinkSync(`/proc/${pid}/fd/${fd}`) === `socket:[${sockets[0][9]}]`) { return Number(pid) }
        }
      } catch { continue }
    }
  }
  throw new Error(`${server.url}: refusing to take over an unknown listener`)
}

export async function takeover(server: Server) {
  const pid = listener(server)
  if (!pid) { return }
  const service = groups(pid).find(part => part.endsWith(".service") && !/^user@\d+\.service$/.test(part))
  if (service) { throw new Error(`PID ${pid} belongs to ${service}; refusing takeover`) }
  protectCaller(pid)
  if ((await observe(server)).pid !== pid || listener(server) !== pid) {
    throw new Error("cannot verify OpenCode listener")
  }
  process.kill(pid, "SIGTERM")
  for (let i = 0; i < 100; i++) {
    if (!listener(server)) { return }
    await Bun.sleep(100)
  }
  throw new Error("OpenCode did not release its port")
}
