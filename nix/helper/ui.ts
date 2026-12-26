import { closeSync, mkdirSync, openSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

const state = join(homedir(), ".local/state/office")
let directory = join(state, "logs")
let interactive = false
let log: string | undefined
const print = (line: string) => process.stderr.write(line + "\n")

export function start(name: string, args: Array<string>, manifest: unknown) {
  if (manifest && typeof manifest === "object" && "stateDir" in manifest && typeof manifest.stateDir === "string" &&
      (!("name" in manifest) || manifest.stateDir !== join(state, String(manifest.name)))) {
    directory = join(manifest.stateDir, "logs")
  }
  interactive = !!process.stdout.isTTY && !!process.stderr.isTTY && process.env.TERM !== "dumb" &&
    !args.some(arg => ["--json", "--lock", "--timer", "--activation", "--withdraw"].includes(arg)) && name !== "run-job"
  if (interactive) { print(`┌  office ${name}\n│`) }
}

export function finish() {
  if (interactive) { print(process.exitCode ? "└  Failed" : "└  Done") }
}

export function summary(text: string, record?: unknown) {
  if (interactive) { print(`◆  ${text}`) }
  else if (record !== undefined) { process.stdout.write(JSON.stringify(record) + "\n") }
}

export async function step<T>(label: string, work: () => Promise<T>) {
  if (!interactive || process.env.OFFICE_VERBOSE === "1") { return work() }
  const frames = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏"
  let i = 0
  const tick = () => process.stderr.write(`\r${frames[i++ % frames.length]}  ${label}`)
  tick()
  const timer = setInterval(tick, 90)
  try {
    const result = await work()
    print(`\r✔  ${label}`)
    return result
  } catch (error) {
    print(`\r✖  ${label}`)
    throw error
  } finally {
    clearInterval(timer)
  }
}

export async function runNix(label: string, cmd: Array<string>, cwd?: string, failure = `failed: ${cmd[0]}`) {
  return step(label, async () => {
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    const path = log ?? join(directory, `${new Date().toISOString()}-${process.pid}.log`)
    const fd = openSync(path, log ? "a" : "ax", 0o600)
    log = path
    let tail = ""
    try {
      const child = Bun.spawn(cmd, { cwd, env: process.env, stdout: "pipe", stderr: "pipe" })
      const stdout = new Response(child.stdout).text()
      for await (const chunk of child.stderr) {
        writeFileSync(fd, chunk)
        if (process.env.OFFICE_VERBOSE === "1") { process.stderr.write(chunk) }
        tail = (tail + Buffer.from(chunk).toString()).slice(-65_536)
      }
      const output = await stdout
      if (await child.exited !== 0) { throw new Error(failure) }
      return output.trimEnd()
    } catch (error) {
      print(`\nNix log: ${path}`)
      if (tail && process.env.OFFICE_VERBOSE !== "1") { print(tail.trimEnd().split("\n").slice(-20).join("\n")) }
      throw error
    } finally {
      closeSync(fd)
    }
  })
}
