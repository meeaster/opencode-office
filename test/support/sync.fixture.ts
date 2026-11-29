import { expect } from "bun:test";
import { appendFileSync } from "node:fs";
import { join } from "node:path";

import { changeText } from "../../src/lib/change.ts";
import { sync } from "../../src/commands/sync.ts";
import { run } from "./effect.ts";
import { sharedToolsLock } from "./test-package.ts";

export async function syncLines(...args: Parameters<typeof sync>) {
  return (await run(sync(...args))).map(changeText);
}

/** Records the office package's shared tools in the office.lock of the office in `dir`, so its sync selects no release of them. */
export function recordSharedTools(dir: string): void {
  appendFileSync(join(dir, "office.lock"), sharedToolsLock());
}

/** The line every sync of an office without consent to manage the machine ends with. */
export const unmanaged = expect.stringMatching(/^not linking machine\.toml and \.office\/mise\/ into /);
