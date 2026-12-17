// Regenerate the trusted API observations from the reviewed collection only.
import { assetEvidence, forge } from "../helper/admission-authority.ts"
import pins from "./releases.json"
import git from "./git.json"
const entries = [
  ...Object.entries(git).map(([id, pin]) => [id, async () => {
    const i = id.lastIndexOf("/")
    const evidence = await forge(id.slice(0,i), id.slice(i+1), pin.metadata)
    if (evidence.time !== pin.time) { throw Error("forge timestamp mismatch") }
    return evidence
  }] as const),
  ...Object.values(pins).filter(p => p.url.startsWith("https://github.com/")).map(p => [p.url, async () => {
    const match = p.url.match(/^https:\/\/github\.com\/([^/]+\/[^/]+)\/releases\/download\/([^/]+)\//)
    if (!match) { throw new Error("invalid release URL") }
    const [, repo, tag] = match
    const hash = p.hash.startsWith("sha256-") ? Buffer.from(p.hash.slice(7), "base64").toString("hex") : p.hash
    return assetEvidence(p.url, `https://api.github.com/repos/${repo}/releases/tags/${tag}`, hash, p.releaseDate)
  }] as const),
]
const verified = {}
for (const [id, verify] of entries) {
  try { Object.assign(verified, { [id]: await verify() }) }
  catch (error) { process.stderr.write(`${id}: ${String(error)}\n`); process.exitCode = 1 }
}
process.stdout.write(JSON.stringify(verified, null, 2) + "\n")
