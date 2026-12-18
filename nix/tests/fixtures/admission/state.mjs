// Pre-aged observations ONLY for functional tests inside a disposable container.
// Never write the reviewed collection, a candidate ledger or real admission state.
import { observeExact } from "../../../helper/admission-git.ts"
const [file, mode] = process.argv.slice(2)
const m = await globalThis.Bun.file(file).json()
if (process.env.HOME !== "/home/dev" && !process.env.B5_DISPOSABLE || !m.stateDir.startsWith(process.env.HOME + "/") || !["images", "releases"].includes(mode)) { throw Error("fixture state only") }
const first = Date.now() - 73 * 3_600_000
process.stdout.write(`FIXTURE ONLY: simulated first-seen ${mode} in ${m.stateDir}\n`)
if (mode === "images") {
  for (const image of Object.keys(m.imageLedger)) {
    const [name,digest] = image.split("@")
    const [registry,...parts] = name.split("/")
    const host = registry === "docker.io" ? "registry-1.docker.io" : registry
    observeExact(m.stateDir, image, `https://${host}/v2/${parts.join("/").split(":")[0]}/manifests/${digest}`, first)
  }
} else {
  for (const {url,hash,version} of Object.values(m.releases)) {
    if (url.startsWith("https://github.com/") || /\/tar\.gz\/[0-9a-f]{40}$/.test(url)) { continue }
    const hex = hash.startsWith("sha256-") ? Buffer.from(hash.slice(7),"base64").toString("hex") : hash
    let key = `${url}#sha256=${hex}`
    if (url.startsWith("https://awscli.amazonaws.com/")) {
      const { awsObserver } = await import("../../../helper/admission-aws.ts")
      key += `&binding=${awsObserver(url, hex, version).identity}`
    }
    observeExact(m.stateDir, key, url, first)
  }
}
