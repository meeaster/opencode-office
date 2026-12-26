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
