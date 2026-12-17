import { readFileSync, writeFileSync } from "node:fs"

const [folder, prefix, id, output] = process.argv.slice(2)
const read = file => readFileSync(file, "utf8")
const lock = globalThis.Bun.YAML.parse(read("pnpm-lock.yaml"))
// All non-builtin runtime imports of the collection's plugin graph are
// OpenCode externals. Resolve those against the plugin host, not Office CLI.
for (const [name, importer, manifest] of [
  ["effect", "test/plugin-host", "host.json"],
  ["@opencode/plugin", ".", "package.json"],
]) {
  const pin = JSON.parse(read(manifest)).devDependencies[name]
  const locked = lock.importers[importer].devDependencies[name]
  if (locked.version.split("(")[0] !== pin || !lock.packages[name + "@" + pin]?.resolution.integrity)
    { throw new Error("Missing locked plugin host dependency: " + name) }
}

// Adapt the *build copy* of the reader: a Nix workspace has no package.json
// marker and retained files live under stateDir. Keep all lstat checks.
const reader = "sdk/applied-settings.ts"
let code = read(reader)
for (const [before, after] of [
  ["const root = resolve(officeRoot);", "const root = __officeBinding.state;"],
  ["join(office, binding.assets,", "join(__officeBinding.state, binding.assets,"],
  ["const office = yield* officeRootAt(start);", "const office = Option.some(__officeBinding.root);"],
  ["if (marked(dir))", "if (dir === __officeBinding.root)"],
]) {
  if (code.split(before).length !== 2) { throw new Error("Review SDK binding: " + before) }
  code = code.replace(before, after)
}
writeFileSync(reader, code)
if (folder === "packages/office")
  { writeFileSync("packages/office/plugin/instructions.ts", read(import.meta.dir + "/guidance.mjs")) }

writeFileSync("entry.js", `import plugin from "./${folder}/plugin/index.ts";
export * from "./${folder}/plugin/index.ts";
if (plugin.id !== ${JSON.stringify(id)}) throw new Error("Declared OpenCode ID differs from plugin.id in " + ${JSON.stringify(folder)});
export default { ...plugin, id: ${JSON.stringify(prefix)} + plugin.id };`)
const result = await globalThis.Bun.build({
  entrypoints: ["./entry.js"], target: "bun", env: "disable", macros: false,
  external: ["effect", "effect/*", "@opencode/plugin", "@opencode/plugin/*"],
})
if (result.outputs.length !== 1 || result.outputs[0].kind !== "entry-point")
  { throw new Error("Expected a self-contained plugin entry") }
writeFileSync(output, await result.outputs[0].text())
