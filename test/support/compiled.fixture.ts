import { linkSync } from "node:fs";

import { compile } from "../../src/build.ts";
import { run } from "./effect.ts";

/** The full suite builds this checkout once. Targeted files build on demand; variant distributions always build themselves. */
export async function fixtureExecutable(output: string) {
  const compiled = process.env.OFFICE_TEST_DISTRIBUTION;

  if (compiled === undefined) {
    await run(compile(output));
  } else {
    // Both paths are in the test runner's scratch filesystem; fixtures only execute this binary.
    linkSync(compiled, output);
  }
}
