import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"

const [root, ...skills] = process.argv.slice(2)
const standalone = new Set(skills)
for (const shared of [false, true]) {
  const folder = join(root, "workflows", shared ? "_shared" : "")
  if (!existsSync(folder)) { continue }
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    const name = entry.name
    if (!entry.isDirectory() || name.startsWith(".") || (!shared && name === "_shared")) { continue }
    const dir = join(folder, name)
    const file = join(dir, shared ? "SKILL.md" : "skill/SKILL.md")
    const warn = message => process.stderr.write(`${file}: ${message}\n`)
    const readme = existsSync(join(dir, "README.md"))
    if (!existsSync(file)) {
      if (!shared && (readme || existsSync(join(dir, "SKILL.md")))) { warn("missing workflow entrypoint") }
      continue
    }
    if (!shared && !readme) { warn("missing README.md") }
    if (!shared && (standalone.has(name) || existsSync(join(root, ".agents/skills", name, "SKILL.md"))))
      { warn("skill ID collision; rename the workflow") }
    // Diagnostics never load tools, run workflows or print private definitions.
    const header = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(readFileSync(file, "utf8"))
    try {
      const metadata = header && globalThis.Bun.YAML.parse(header[1])
      if (!metadata?.description?.trim()) { warn("missing description") }
      const approval = metadata?.metadata?.["office/approval"]
      if (approval !== undefined && !["ask", "allow"].includes(approval)) { warn("invalid approval; loading asks") }
      const model = metadata?.metadata?.["office/model"]
      if (!shared && model !== undefined && !/^[^/\s#]+\/[^\s#]+(#[^/\s#]+)?$/.test(model.trim()))
        { warn("invalid model; runs use the session model") }
    } catch { warn("invalid frontmatter") }
  }
}