import { loadOffice } from "../../src/office.ts";
import type { OfficeConfig } from "../../src/schema.ts";
import { run } from "./effect.ts";

export function fixtureOffice(dir: string, config: Partial<OfficeConfig> = {}) {
  return run(loadOffice(dir, { name: "t", plugins: [], packages: [], ...config }));
}
