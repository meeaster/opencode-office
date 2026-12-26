import { readFileSync } from "node:fs"
import { listener } from "./listener.ts"
import type { Server } from "./runtime.ts"
import { observe } from "./runtime.ts"

function groups(pid: number) {
  const lines = readFileSync(`/proc/${pid}/cgroup`, "utf8").split("\n")
  const paths = lines.filter(line => /^(0:|\d+:name=systemd):\//.test(line))
  if (!paths.length) { throw new Error(`unknown systemd ownership: PID ${pid}`) }
  return paths.flatMap(path => path.split("/"))
}

export function protectCaller(pid: number, unit?: string, invocation?: string) {
  if ((invocation && process.env.INVOCATION_ID === invocation) || (unit && groups(process.pid).includes(unit))) {
    throw new Error("refusing to restart the calling service")
  }
  if (!(pid > 1)) { return }
  for (let parent = process.ppid; parent > 1;) {
    if (pid === parent) { throw new Error("refusing to stop the calling server") }
    const stat = readFileSync(`/proc/${parent}/stat`, "utf8")
    parent = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1])
  }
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
    // The kernel can still list a closing socket after /proc/<pid>/fd has
    // disappeared. Require an empty port before starting the replacement.
    try {
      const current = listener(server)
      if (!current) { return }
      if (current !== pid) { throw new Error("listener changed during takeover") }
    } catch (error) {
      if (i === 99) { throw error }
    }
    await Bun.sleep(100)
  }
  throw new Error("OpenCode did not release its port")
}
