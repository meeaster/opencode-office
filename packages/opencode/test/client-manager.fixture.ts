import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { Effect } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

/** A user manager reporting just this server's state to read-only clients. */
export function clientManager(folder: string, pid?: number) {
  writeFileSync(join(folder, "systemctl"), `#!/bin/sh
[ "$1 $2" = "--user show" ] || exit 1
echo ActiveState=${pid ? "active" : "inactive"}
echo MainPID=${pid ?? 0}
`, { mode: 0o755 });
}

export const withClientManager = (folder: string) => Effect.updateService(ChildProcessSpawner.ChildProcessSpawner, spawner =>
  ChildProcessSpawner.make(command => ChildProcess.isStandardCommand(command) && command.command === "systemctl"
    ? spawner.spawn(ChildProcess.make(join(folder, "systemctl"), command.args, command.options))
    : Effect.die("unexpected command in client manager fixture")));
