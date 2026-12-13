import { expect, test } from "bun:test";
import { join } from "node:path";
import { Effect, FileSystem } from "effect";
import { writeSynced } from "../../../src/inspection.ts";
import { run } from "../../../test/support/effect.ts";
import { officeInstructions } from "../plugin/instructions.ts";

test("prompts name the office root from any folder in it and use only the applied policy, including incomplete sync and disabled firewall", () => run(Effect.scoped(Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* fs.makeTempDirectoryScoped();
  yield* fs.writeFileString(join(dir, "office.ts"), 'throw new Error("PRIVATE")');
  expect(yield* officeInstructions(dir)).toBe("");
  yield* fs.writeFileString(join(dir, "package.json"), '{"office":{"format":1}}');
  expect(yield* officeInstructions(dir)).toContain("guidance unavailable");
  const apply = (minimumReleaseAge: string, socketFirewall: boolean) => writeSynced(dir, {
    name: "studio", socketFirewall, minimumReleaseAge, phase: "incomplete", warnings: 0, fullSync: "skipped",
    fingerprint: "a".repeat(64), jobs: [], packages: [],
  });
  yield* apply("36h", true);
  const prompt = yield* officeInstructions(join(dir, "nested"));
  expect(prompt).toContain("# The studio office");
  expect(prompt).toContain(`Office root: \`${dir}\`. Unless otherwise stated, relative paths in office-provided context start there`);
  expect(yield* officeInstructions(join(dir, "repos/app"))).toBe(yield* officeInstructions(dir));
  expect(prompt).toContain("at least 36h old");
  expect(prompt).toContain("sync is incomplete");
  expect(prompt).not.toContain("PRIVATE");
  yield* apply("0d", true);
  expect(yield* officeInstructions(dir)).toContain("as soon as they're published");
  yield* apply("3d", false);
  expect(yield* officeInstructions(dir)).not.toContain("Socket Firewall");
}))));
