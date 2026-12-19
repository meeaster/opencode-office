import { object, string } from "./admission-json.ts"
import { handle, path, run } from "./entry.ts"
import usage from "./usage.json"

const builtins = new Map(Object.entries({ ...usage.Core, ...usage.Maintenance }))

function help(commands: ReturnType<typeof object>) {
  const names = Object.keys(commands).sort()
  const width = Math.max(...names.map(name => name.length))
  return [
    "Usage: office [--verbose] <command> [options]",
    "", "Core:", "  " + Object.keys(usage.Core).join("  "),
    "", "Maintenance:", "  " + Object.keys(usage.Maintenance).join("  "),
    "", "Modules:",
    ...names.map(name => `  ${name.padEnd(width)}  ${string(object(commands[name]).description)}`),
    ...(names.length ? [] : ["  (none enabled)"]),
  ].join("\n")
}

await handle(async () => {
  const argv = Bun.argv.slice(2)
  if (argv[0] === "--verbose") {
    process.env.OFFICE_VERBOSE = "1"
    argv.shift()
  }
  const [name, ...args] = argv
  const file = Bun.file(path)
  if (builtins.has(name)) {
    if (args.includes("--verbose")) {
      process.env.OFFICE_VERBOSE = "1"
      args.splice(args.indexOf("--verbose"), 1)
    }
    if (args.includes("--help")) {
      process.stdout.write(`Usage: office ${name} ${builtins.get(name)}`.trimEnd() + "\n")
      return
    }
    return run(name, args, await file.json())
  }

  const showHelp = name === "--help" || name === "help"
  const manifest = showHelp && !await file.exists() ? {} : object(await file.json())
  const commands = object(object(manifest.cli ?? {}).commands ?? {})
  if (showHelp && !args.length) {
    process.stdout.write(help(commands) + "\n")
    return
  }
  if (!Object.hasOwn(commands, name)) { throw new Error(help(commands)) }
  const executable = string(object(commands[name]).executable)
  if (!executable.startsWith("/nix/store/") || executable.split("/").includes("..")) {
    throw new Error(`expected a Nix store executable for ${name}`)
  }
  const child = Bun.spawn([executable, ...args], {
    env: { ...process.env, OFFICE_MANIFEST: path, OFFICE_ROOT: string(manifest.dir) },
    stdin: "inherit", stdout: "inherit", stderr: "inherit",
  })
  process.exitCode = await child.exited
})
