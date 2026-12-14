import { test } from "bun:test";
import { interrupt } from "./lifecycle/termination.fixture.ts";

for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
  test(`${signal} to the launcher stops a typed package command and its descendants`, () => interrupt("command", signal));
}

test("SIGTERM to the launcher stops an applied down hook and its descendants", () => interrupt("down", "SIGTERM"));
test("SIGTERM to the launcher stops a package sync hook and its descendants", () => interrupt("sync", "SIGTERM"));
