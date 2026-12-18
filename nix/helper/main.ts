import { readdirSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { start, finish } from "./ui.ts"

const commands = join(import.meta.dir, "commands")
const files = readdirSync(commands).filter((file) => file.endsWith(".ts"))
const argv = Bun.argv.slice(2)
if (argv[0] === "--verbose") {
  process.env.OFFICE_VERBOSE = "1"
  argv.shift()
}
const [name, ...args] = argv
if (["update", "policy", "up", "down", "check", "status"].includes(name) && args.includes("--verbose")) {
  process.env.OFFICE_VERBOSE = "1"
  args.splice(args.indexOf("--verbose"), 1)
}
const path = process.env.OFFICE_MANIFEST ?? join(homedir(), ".local/share/office/current.json")

function isCommand(value: unknown): value is { default(manifest: unknown, args: Array<string>): Promise<void> } {
  return !!value && typeof value === "object" && "default" in value && typeof value.default === "function"
}

try {
  if (!files.includes(`${name}.ts`)) {
    throw new Error(`usage: office ${files.map((file) => file.slice(0, -3)).join("|")} ...`)
  }
  const manifest: unknown = await Bun.file(path).json()
  const command: unknown = await import(join(commands, `${name}.ts`))
  if (!isCommand(command)) {
    throw new Error(`invalid office command: ${name}`)
  }
  start(name, args, manifest)
  await command.default(manifest, args)
} catch (error) {
  process.stderr.write(`office: ${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
} finally {
  finish()
}
