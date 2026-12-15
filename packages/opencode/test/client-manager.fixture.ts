import { writeFileSync } from "node:fs";
import { join } from "node:path";

/** A user manager reporting just this server's state to read-only clients. */
export function clientManager(folder: string, pid?: number) {
  writeFileSync(join(folder, "systemctl"), `#!/bin/sh
[ "$1 $2" = "--user show" ] || exit 1
echo ActiveState=${pid ? "active" : "inactive"}
echo MainPID=${pid ?? 0}
`, { mode: 0o755 });
}
