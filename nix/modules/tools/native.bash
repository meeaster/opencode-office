set -euo pipefail
# Use the wrapper's own dependency tree and Node ABI; a global replacement is not enough.
wiki=$(jq -er '.tools.openwiki.bins.openwiki' "$MANIFEST")
root=${wiki%/bin/openwiki}/libexec/openwiki/node_modules
test -x "$wiki"
node - "$root" <<'JS'
const Database = require(process.argv[2] + "/better-sqlite3")
const db = new Database("wiki.db")
db.exec("create table pages(title text)")
db.prepare("insert into pages values (?)").run("Fixture")
db.close()
const read = new Database("wiki.db", { readonly: true })
if (read.prepare("select title from pages").get().title !== "Fixture") process.exit(1)
read.close()
JS
check openwiki "native better-sqlite3 round trip"

cat >drive.ts <<'TS'
import { Effect } from "effect"
export default Effect.sync(() => { console.log("drive-answer", 6 * 7) })
TS
timeout 60 opencode-drive run ./drive.ts >drive.log
grep -F 'drive-answer 42' drive.log
check opencode-drive "compile and run a local Effect program"

test "$(zig-0.15 version)" = 0.15.2
timeout 30 termctrl show --wait-for 'PTY-42' -- bash -c 'echo PTY-42; read -r reply' >screen
grep -F PTY-42 screen
check terminal-control "capture a live terminal"
