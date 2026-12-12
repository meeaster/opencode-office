import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Effect } from "effect";
import { PackageError } from "@office/core/sdk";
import { failureOf, run } from "../../../test/support/effect.ts";
import { applyDelivery, planDelivery } from "../links.ts";

let office: string;

beforeEach(() => {
  office = mkdtempSync(join(tmpdir(), "exclude-copy-"));
});

afterEach(() => rmSync(office, { recursive: true, force: true }));

async function linkedSkill(path: string) {
  const target = join(office, path);

  mkdirSync(join(office, "skills/demo"), { recursive: true });
  writeFileSync(join(office, "skills/demo/SKILL.md"), "original");
  mkdirSync(dirname(target), { recursive: true });
  symlinkSync("../../skills/demo", target);

  const receipt = { links: new Map([[path, "../../skills/demo"]]), copies: new Set<string>() };
  const wanted = new Map([[path, { kind: "copy" as const, source: join(office, "skills/demo"), label: "demo" }]]);
  const { changes, problems } = await run(planDelivery(office, wanted, receipt));
  expect(problems).toEqual([]);

  return { target, changes, receipt };
}

test("a refused directory exclusion keeps the previous link", async () => {
  const path = ".agents/skills/demo";
  const { target, changes, receipt } = await linkedSkill(path);

  const failure = await failureOf(applyDelivery(office, changes, receipt, at => at.endsWith("/") ? Effect.fail(new PackageError({ message: "Git refused the directory" })) : Effect.succeed([])));

  expect(failure.message).toBe("Git refused the directory");
  expect(readFileSync(join(target, "SKILL.md"), "utf8")).toBe("original");
});

test("a link's path and then its folder are excluded, the link set aside while Git checks the folder", async () => {
  const path = ".agents/skills/demo";

  const { changes, receipt } = await linkedSkill(path);
  const asked: Array<string> = [];

  const lines = await run(applyDelivery(office, changes, receipt, at => Effect.sync(() => {
    asked.push(at);

    return [`excluded ${at}`];
  })));

  expect(asked).toEqual([path, `${path}/`]);
  expect(lines).toEqual([`excluded ${path}`, `excluded ${path}/`, `copied skill ${path} (demo)`]);
});
