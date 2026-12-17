import { writeFileSync } from "node:fs"

export default {
  id: "example.ticker",
  setup({ options }: { options: { version: string } }) {
    writeFileSync("ticker-loaded.json", JSON.stringify({ pid: process.pid, version: options.version }))
  },
}
