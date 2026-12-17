import { readFileSync, readdirSync, readlinkSync, realpathSync } from "node:fs"
import type { Server } from "./runtime.ts"

// Establish socket ownership before sending a credential or trusting an API-supplied PID.
export function listener(server: Server) {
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
          // A request socket may close between readdir and readlink. Continue
          // inspecting this executable's remaining descriptors, not the next PID.
          try {
            if (readlinkSync(`/proc/${pid}/fd/${fd}`) === `socket:[${sockets[0][9]}]`) { return Number(pid) }
          } catch { continue }
        }
      } catch { continue }
    }
  }
  throw new Error(`${server.url}: refusing to take over an unknown listener`)
}
