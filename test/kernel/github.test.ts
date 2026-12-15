import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect, Result } from "effect";
import { gitChecks } from "../../src/commands/check/repository.ts";
import { credentialGh, githubStep, planGithub, unreachableSources } from "../../src/github.ts";
import { resolveTools } from "../../src/schema.ts";
import { capturingLog, run } from "../support/effect.ts";

test("setup uses selected read and write declarations, leaves native credentials in place and explains an inaccessible source", async () => {
  const dir = mkdtempSync(join(tmpdir(), "office-github-"));
  const original = process.env.GIT_ALLOW_PROTOCOL;
  try {
    process.env.GIT_ALLOW_PROTOCOL = "file";
    const source = 'throw new Error("must not evaluate the owner again");\n';
    writeFileSync(join(dir, "office.ts"), source);
    const office = {
      name: "demo", dir, state: dir, git: undefined, opencode: undefined,
      packages: [], socketFirewall: true, tools: resolveTools({}),
    };
    const read = "https://github.com/example/handbook.git";
    const write = "https://github.com/example/project.git";
    const access = [
      { owner: "skills", name: "source 2", url: read, access: "read" },
      { owner: "repos", name: "project", url: write, access: "read-write" },
    ] as const;
    const plan = await run(planGithub(office, access));
    expect(plan.private).toEqual([
      { what: "skills source 2", url: read, pushes: false },
      { what: "repos project", url: write, pushes: true },
    ]);
    expect(plan.pushes).toEqual([{ what: "repos project", url: write, pushes: true }]);

    const lines: Array<string> = [];
    await run(capturingLog(githubStep(office, plan, undefined), lines));
    expect(lines.join("\n")).toContain("native Git credentials");
    await run(capturingLog(githubStep(office, { ...plan, private: [] }, undefined), lines));
    expect(lines.join("\n")).toContain("repos project reads without a login, but agents can't push");
    const problems = await run(unreachableSources(office, access));
    expect(problems[0]).toContain(`skills source 2 (${read})`);
    expect(problems[1]).toContain('git: { credentials: "gh" } in Office.define in office.ts');
    expect(readFileSync(join(dir, "office.ts"), "utf8")).toBe(source);
  } finally {
    if (original === undefined) {
      delete process.env.GIT_ALLOW_PROTOCOL;
    } else {
      process.env.GIT_ALLOW_PROTOCOL = original;
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Git credentials reject an old gh even without Workspace", async () => {
  const office = {
    name: "notes", dir: "/", state: "/", git: { credentials: "gh" as const },
    opencode: undefined, packages: [], socketFirewall: false, tools: resolveTools({}),
  };
  const failures: Array<string> = [];
  await run(gitChecks(office, (ok, name, detail) => Effect.sync(() => {
    if (!ok) {
      failures.push(`${name}: ${detail}`);
    }
  }), [], () => Effect.succeed(Result.succeed({ version: "2.103.0", path: "/fixture/gh", managed: false }))));
  expect(failures).toEqual([expect.stringContaining("GitHub credentials require gh >= 2.104.0; found 2.103.0")]);
});

test("missing gh with Workspace points to its installer", () => {
  const result = credentialGh(undefined, true);
  expect(Result.isFailure(result) && result.failure.message).toContain("Run office setup --install-deps");
});
