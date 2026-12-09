import { appendFileSync } from "node:fs";
import { join } from "node:path";

import { changeText } from "../../src/lib/change.ts";
import { sync } from "../../src/commands/sync.ts";
import { run } from "./effect.ts";
import { sharedToolsLock } from "./test-package.ts";

export async function syncLines(...args: Parameters<typeof sync>) {
  return (await run(sync(...args))).map(changeText);
}

/** Records required packages' shared tools in office.lock, so sync selects no release of them. */
export function recordSharedTools(dir: string): void {
  appendFileSync(join(dir, "office.lock"), sharedToolsLock("  core:bun: { version: 1.4.4 }"));
}

/** The line every sync of an office without consent to manage the machine ends with. */
export const unmanaged = /^not linking machine\.toml and \.office\/mise\/ into /;
