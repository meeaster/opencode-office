import { test } from "bun:test";
import { interrupt } from "./termination.fixture.ts";

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  test(`${signal} to the launcher stops a full-sync item and its descendants`, () => interrupt("fullSync", signal));
}
