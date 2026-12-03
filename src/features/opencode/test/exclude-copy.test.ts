import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Effect } from "effect";
import { OfficeError } from "../../../office.ts";
import { failureOf, run } from "../../../../test/support/effect.ts";
import { excludeCopy } from "../delivery.ts";

let office: string;

beforeEach(() => {
  office = mkdtempSync(join(tmpdir(), "exclude-copy-"));
});

afterEach(() => rmSync(office, { recursive: true, force: true }));

function linkedSkill(path: string) {
  const target = join(office, path);

  mkdirSync(join(office, "skills/demo"), { recursive: true });
  writeFileSync(join(office, "skills/demo/SKILL.md"), "original");
  mkdirSync(dirname(target), { recursive: true });
  symlinkSync("../../skills/demo", target);

  return target;
}

test("a refused directory exclusion keeps the previous link", async () => {
  const path = ".agents/skills/demo";
  const target = linkedSkill(path);

  const failure = await failureOf(excludeCopy(office, path, at => at.endsWith("/") ? Effect.fail(new OfficeError({ message: "Git refused the directory" })) : Effect.succeed([])));

  expect(failure.message).toBe("Git refused the directory");
  expect(readFileSync(join(target, "SKILL.md"), "utf8")).toBe("original");
});

test("a link's path and then its folder are excluded, the link set aside while Git checks the folder", async () => {
  const path = ".agents/skills/demo";

  linkedSkill(path);
  const asked: Array<string> = [];

  const lines = await run(excludeCopy(office, path, at => Effect.sync(() => {
    asked.push(at);

    return [`excluded ${at}`];
  })));

  expect(asked).toEqual([path, `${path}/`]);
  expect(lines).toEqual([`excluded ${path}`, `excluded ${path}/`]);
});
