import { expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { git } from "../support/git.ts";
import { commitProject } from "../support/typed-project.ts";
import { disabled, lifecycleProject } from "./lifecycle-project.fixture.ts";

test("broken desired imports and setup stop manual jobs; applied jobs use the synced reference and checked delivery", async () => {
  using o = await lifecycleProject();
  const heartbeat = { schedule: "@hourly", script: "scripts/heartbeat.sh" };
  const repo = join(o.root, "source");
  git(["init", "-qb", "main", repo]);
  writeFileSync(join(repo, "document"), "original");
  commitProject(repo);
  o.consent();
  o.select(["report"], { options: {
    cron: { jobs: { heartbeat }, overrides: { ...disabled, "package.references.update": { enabled: true } } },
    references: { entries: [{ name: "docs", url: repo, ref: "main" }] },
  } });
  o.pkg("report", '{setup: c => cron.jobs.add(c, {name:"digest",schedule:"@daily",script:"digest.sh"})}',
    'import { cron } from "@office/core/cron/handles";', 'requires:["cron"]');
  o.write(heartbeat.script, "echo mine > heartbeat-ran");
  o.write("packages/local/report/digest.sh", "echo delivered; exit 23");
  o.cli(0, "sync");
  const checkout = join(o.dir, "references/docs");
  const failures = o.cli(1, "check").split("\n").filter(line => line.startsWith("FAIL "));
  expect(failures).toHaveLength(3);
  for (const failure of failures) {
    expect(failure).toMatch(/^FAIL package systemd: .*\.timer is missing/);
  }
  writeFileSync(join(repo, "document"), "advanced");
  const next = commitProject(repo);
  for (const message of ["broken import", "broken setup"]) {
    if (message === "broken import") {
      o.pkg("report", "{}", 'throw Error("broken import");');
    } else {
      o.pkg("report", '{setup: () => Effect.fail(new PackageError({message:"broken setup"}))}');
    }
    for (const id of ["package.references.update", "office.heartbeat"]) {
      expect(o.cli(1, "cron", "run", id)).toContain(message);
    }
    expect(existsSync(join(o.dir, "heartbeat-ran"))).toBe(false);
    expect(git(["rev-parse", "HEAD"], checkout)).not.toBe(next);
  }
  o.write("office.ts", 'throw Error("owner must not run")');
  o.write(heartbeat.script, "echo live > heartbeat-ran");
  o.cli(0, "applied", "cron", "run", "office.heartbeat");
  expect(o.read("heartbeat-ran")).toBe("live\n");
  o.cli(0, "applied", "cron", "run", "package.references.update");
  expect(git(["rev-parse", "HEAD"], checkout)).toBe(next);
  expect(o.read("references/docs/document")).toBe("advanced");
  o.write("packages/local/report/digest.sh", "exit 0");
  expect(o.cli(23, "applied", "cron", "run", "package.report.digest")).toContain("delivered");
  o.write(".office/packages/report/digest.sh", "exit 0");
  expect(o.cli(1, "applied", "cron", "run", "package.report.digest")).toContain("differs from its receipt");
}, 40_000);
