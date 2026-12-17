import { readdirSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

const commands = join(import.meta.dir, "commands")
const files = readdirSync(commands).filter((file) => file.endsWith(".ts"))
const [name, ...args] = Bun.argv.slice(2)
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
  await command.default(manifest, args)
} catch (error) {
  process.stderr.write(`office: ${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
}
