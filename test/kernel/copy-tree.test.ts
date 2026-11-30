import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Effect } from "effect";
import { planCopy } from "../../sdk/copy-tree.ts";
import { failureOf, run } from "../support/effect.ts";

let office: string;

beforeEach(() => {
  office = mkdtempSync(join(tmpdir(), "copy-tree-"));
});

afterEach(() => rmSync(office, { recursive: true, force: true }));

const copy = (source: string, destination: string) => run(Effect.flatMap(planCopy(source, destination), plan => plan.write(office)));

function write(path: string, bytes: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, bytes);
}

test("a copy refuses source symlinks, preserves file modes and skips unchanged files", async () => {
  const source = join(office, "source");
  const destination = join(office, ".opencode/plugins/demo");
  const original = join(source, "index.js");
  const copied = join(destination, "index.js");

  write(original, "export default {};\n");
  chmodSync(original, 0o700);
  symlinkSync("index.js", join(source, "alias"));
  expect((await failureOf(planCopy(source, destination))).message).toEndWith("alias: symbolic link");
  rmSync(join(source, "alias"));
  await copy(source, destination);
  const before = statSync(copied);
  const same = await run(planCopy(source, destination));

  expect(before.mode & 0o777).toBe(0o700);
  expect(same.differences).toEqual([]);
  await run(same.write(office));
  expect(statSync(copied).ino).toBe(before.ino);
  expect(statSync(copied).mtimeMs).toBe(before.mtimeMs);

  chmodSync(original, 0o600);
  await copy(source, destination);
  expect(statSync(copied).mode & 0o777).toBe(0o600);
});

test("applying a plan refuses redirected parents, including for stale file removal", async () => {
  const source = join(office, "source");
  const destination = join(office, ".agents/skills/demo");
  const assets = join(destination, "assets");
  const outside = join(office, "outside");

  write(join(source, "assets/changed"), "new");
  write(join(assets, "changed"), "old");
  write(join(assets, "stale"), "old");
  const plan = await run(planCopy(source, destination));

  renameSync(assets, outside);
  symlinkSync(outside, assets);
  expect((await failureOf(plan.write(office))).message).toEndWith("expected a real folder");
  expect(readFileSync(join(outside, "changed"), "utf8")).toBe("old");
  expect(readFileSync(join(outside, "stale"), "utf8")).toBe("old");

  rmSync(assets);
  renameSync(outside, assets);
  write(join(assets, "changed"), "new");
  const remove = await run(planCopy(source, destination));

  renameSync(assets, outside);
  symlinkSync(outside, assets);
  expect((await failureOf(remove.write(office))).message).toEndWith("expected a real folder");
  expect(readFileSync(join(outside, "stale"), "utf8")).toBe("old");
});
