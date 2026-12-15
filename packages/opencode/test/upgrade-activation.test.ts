import { expect, test } from "bun:test";
import { Effect } from "effect";
import { parseUnsafe } from "effect/SemVer";
import { activation, release } from "../upgrade.ts";

for (const policy of ["hold", "restart"] as const) {
  test(`activation under ${policy} compares release versions before applying policy`, () => {
    expect(activation(parseUnsafe("2.3.9"), parseUnsafe("2.3.9"), policy)).toBe("current");
    expect(activation(parseUnsafe("2.3.9+b"), parseUnsafe("2.3.9"), policy)).toBe("current");
    expect(activation(parseUnsafe("2.3.10"), parseUnsafe("2.3.9"), policy)).toBe("downgrade");
    expect(activation(parseUnsafe("2.3.9"), parseUnsafe("2.3.10"), policy)).toBe(policy);
    expect(activation(parseUnsafe("2.3.9-beta.2"), parseUnsafe("2.3.9"), policy)).toBe(policy);
  });
}

test("release normalises API and CLI prefixes and rejects unparseable output", () => {
  for (const value of ["v2.3.9", "opencode v2.3.9"]) {
    expect(Effect.runSync(release(value))).toEqual(parseUnsafe("2.3.9"));
  }
  expect(Effect.runSync(Effect.flip(release("nightly"))).message).toBe("OpenCode did not report a release version");
});
