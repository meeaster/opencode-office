import { expect, test } from "bun:test";
import { typedProject } from "../support/typed-project.ts";
import { install } from "./author-example.fixture.ts";

test("package work checks the local Git repository only on full sync", async () => {
  using f = await typedProject({ withInstaller: true });
  install(f, "package-work");
  expect(f.cli(0, "sync", "--packages")).not.toContain("mirrors: local:");
  expect(f.cli(0, "sync")).toContain("mirrors: local: reachable");
}, 60_000);
