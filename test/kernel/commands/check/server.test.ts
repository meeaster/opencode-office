import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { serviceStates } from "../../../../src/commands/check/services.ts";
import { runtime } from "../../../../src/commands/check/runtime.ts";
import { context } from "../../../../src/commands/check/context.ts";
import { officeToolLookup } from "../../../../src/commands/check/host.ts";
import { collectReports } from "../../../support/check-report.ts";
import { run } from "../../../support/effect.ts";
import { readUnit, writeUnit } from "../../../support/typed-unit.ts";

let rootDir: string;
let dir: string;

beforeEach(() => {
  rootDir = mkdtempSync(join(tmpdir(), "office-check-server-"));
  dir = join(rootDir, "office");
});

afterEach(() => {
  rmSync(rootDir, { recursive: true, force: true });
});

async function runtimeReports(project: Awaited<ReturnType<typeof readUnit>>, rows: string) {
  const { office, gather } = project;
  const { report, lines } = collectReports();
  const bin = join(dir, "bin");
  mkdirSync(bin);
  writeFileSync(join(dir, "compose.yaml"), "services: {}\n");
  writeFileSync(join(bin, "docker"), `#!/bin/sh
case "$*" in
  *"config --format json"*) echo '{"services":{"cache":{"image":"cache@sha256:new"},"web":{},"init":{},"debug":{"profiles":["debug"]}}}' ;;
  *"ps --all"*) printf '%s' '${rows}' ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path ?? ""}`;
  try {
    await run(runtime(office, report, await run(context(office, gather, project)), { states: serviceStates(office), lookup: await run(officeToolLookup(office)) }));
    return lines();
  } finally {
    if (path === undefined) {
      delete process.env.PATH;
    } else {
      process.env.PATH = path;
    }
  }
}

test("without a host server, check compares running services and pinned images with Compose", async () => {
  writeUnit(dir);
  const reports = await runtimeReports(await readUnit(dir), "cache\trunning\t0\tsha256:old\ninit\texited\t0\tbusybox");
  expect(reports).toContain("FAIL containers: running: cache; not running: web; run office up");
  expect(reports).toContain("FAIL running versions: cache runs an older build of cache; run office up");
  expect(reports.some(line => line.includes("OpenCode"))).toBe(false);
});

test("check fails a nonzero init exit while ignoring inactive profiles", async () => {
  writeUnit(dir);
  const reports = await runtimeReports(await readUnit(dir), "cache\trunning\t0\tcache@sha256:new\nweb\trunning\t0\tweb\ninit\texited\t1\tbusybox");
  expect(reports).toContain("FAIL containers: running: cache, web; not running: init; run office up");
});
