// Functional tests only: model a future checksum authority for the six known
// unsupported declarations. No CLI/config option or fixture in the real helper.
import { mock } from "bun:test"
import { dirname, join } from "node:path"
const root = dirname(process.argv[1])
const file = join(root, "admission-observer.ts")
const { observer } = await import(file)
const pins = await globalThis.Bun.file(process.env.FIXTURE_RELEASES ?? "/src/nix/policy/releases.json").json()
if (process.env.HOME !== "/home/dev") { throw Error("disposable fixture only") }
const unsupported = Object.values(pins).filter(({url}) =>
  /^https:\/\/repo\.radeon\.com\//.test(url))
if (unsupported.length !== 6) { throw Error("review fixture observer set") }
mock.module(file, () => ({
  observer(url, hex, version) {
    const pin = unsupported.find(p => p.url === url)
    if (!pin) { return observer(url, hex, version) }
    const expected = pin.hash.startsWith("sha256-") ? Buffer.from(pin.hash.slice(7), "base64").toString("hex") : pin.hash
    if (hex !== expected) { throw Error("wrong fixture digest") }
    // Only state.mjs can supply these observations. No live observations.
    return () => { throw Error("no live fixture authority") }
  },
}))
process.stderr.write("FIXTURE ONLY: simulated checksum authority for six exact pins\n")
const family = process.env.FIXTURE_REALIZES
if (family === "AWS") {
  process.stderr.write("FIXTURE ONLY: AWS CLI simulated age, real signature verification required before extraction\n")
} else if (family) {
  if (family !== "ROCm") { throw Error("unknown fixture release family") }
  const names = unsupported.map(({url}) => url.split("/").pop()).join(", ")
  process.stderr.write(`FIXTURE ONLY: realizing ROCm under simulated authority, NOT admission: ${names}\n`)
}
