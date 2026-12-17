import { file as bunFile, CryptoHasher, write, YAML } from "bun"
// Stage the original multi-platform OCI index, not a Docker save (loses the digest).
import { mkdirSync } from "node:fs"
import { admitImage } from "../../helper/admission-images.ts"
import pin from "./engine-image.json"
const { registry, repository, version, digest, amd64, releaseDate } = pin
const ref = registry + "/" + repository + ":" + version
if (registry !== "ghcr.io" || repository !== "usefulsoftwareco/executor-selfhost" ||
    !/^sha256:[a-f0-9]{64}$/.test(digest) || !(Date.now() - Date.parse(releaseDate) >= 72 * 3_600_000) ||
    YAML.parse(await bunFile("/src/packages/executor/compose.yaml").text()).services.executor.image !== ref + "@" + digest)
  {throw Error("Unapproved Executor archive")}
import { observeExact } from "../../helper/admission-git.ts"
// Disposable compatibility fixture only; no production age claim.
observeExact(process.cwd(), ref+"@"+digest, "https://"+registry+"/v2/"+repository+"/manifests/"+digest, Date.now()-73*3_600_000)
admitImage({
  stateDir: process.cwd(),
  policy: { minimumReleaseAgeHours: 72, sources: { registries: ["ghcr.io"] } },
  imageLedger: { [ref + "@" + digest]: pin },
}, ref + "@" + digest)
process.stdout.write(["Executor fixture:", ref, digest, "fixture first-seen; unverified declaration:", releaseDate, pin.metadata].join(" ") + "\n")
const base = "https://" + registry
const grant = await fetch(base + "/token?service=ghcr.io&scope=repository:" + repository + ":pull")
if (!grant.ok) {throw Error("Anonymous registry read unavailable")}
const { token } = await grant.json()
const accept = "application/vnd.oci.image.index.v1+json, application/vnd.oci.image.manifest.v1+json"
mkdirSync("blobs/sha256", { recursive: true })
async function download(id, manifest) {
  if (!/^sha256:[a-f0-9]{64}$/.test(id)) {throw Error("Invalid OCI descriptor")}
  const url = base + "/v2/" + repository + (manifest ? "/manifests/" : "/blobs/") + id
  const res = await fetch(url, { headers: { authorization: "Bearer " + token, accept } })
  if (!res.ok) {throw Error("Registry refused blob: " + res.status)}
  const bytes = await res.bytes()
  if ("sha256:" + new CryptoHasher("sha256").update(bytes).digest("hex") !== id)
    {throw Error("OCI digest mismatch")}
  await write("blobs/sha256/" + id.slice(7), bytes)
  if (manifest) {return { data: JSON.parse(new TextDecoder().decode(bytes)), size: bytes.length }}
}
const { data, size } = await download(digest, true)
if (!data.manifests.some(m => m.platform.os === "linux" && m.platform.architecture === "amd64" && m.digest === amd64))
  {throw Error("Executor amd64 mismatch")}
for (const descriptor of data.manifests) {
  const { data: image } = await download(descriptor.digest, true)
  for (const blob of [image.config, ...image.layers]) {await download(blob.digest, false)}
}
await write("oci-layout", JSON.stringify({ imageLayoutVersion: "1.0.0" }))
await write("index.json", JSON.stringify({ schemaVersion: 2, manifests: [{
  digest, size, mediaType: data.mediaType,
  annotations: { "io.containerd.image.name": ref, "org.opencontainers.image.ref.name": version },
}] }))
