set -euo pipefail
cat >drive.ts <<'TS'
import { Effect } from "effect"
export default Effect.sync(() => { console.log("drive-answer", 6 * 7) })
TS
timeout 60 opencode-drive run ./drive.ts >drive.log
grep -F 'drive-answer 42' drive.log
check opencode-drive "compile and run a local Effect program"
