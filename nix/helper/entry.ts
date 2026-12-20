import { homedir } from "node:os"
import { join } from "node:path"
import { start, finish } from "./ui.ts"

export const path = process.env.OFFICE_MANIFEST ?? join(homedir(), ".local/share/office/current.json")

function isCommand(value: unknown): value is { default(manifest: unknown, args: Array<string>): Promise<void> } {
  return !!value && typeof value === "object" && "default" in value && typeof value.default === "function"
}

export async function run(name: string, args: Array<string>, manifest: unknown) {
  const command: unknown = await import(`./commands/${name}.ts`)
  if (!isCommand(command)) { throw new Error(`invalid office command: ${name}`) }
  start(name, args, manifest)
  await command.default(manifest, args)
}

export async function handle(action: () => Promise<void>) {
  try {
    await action()
  } catch (error) {
    process.stderr.write(`office: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  } finally {
    finish()
  }
}

// The libexec wrapper supplies the command name before any caller arguments.
if (import.meta.main) {
  await handle(async () => run(Bun.argv[2], Bun.argv.slice(3), await Bun.file(path).json()))
}
