import { file, spawn, spawnSync } from "bun"
const [configFile, adapter, action] = process.argv.slice(2)
const { windowsCommand, powershell } = await import(adapter)
const { office, data } = await file(configFile).json()
const path = spawnSync(["/usr/bin/wslpath", "-w", data])
if (path.exitCode !== 0) { throw new Error("Desktop requires wslpath") }
const script = windowsCommand(office, action, path.stdout.toString().trim())
const ps = spawn([powershell, "-NoProfile", "-NonInteractive", "-Command", script], {
  stdin: "ignore", stdout: "inherit", stderr: "inherit",
})
process.exitCode = await ps.exited
