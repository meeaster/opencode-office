import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { toolPath } from "../../src/tool.ts";
import { parseSpans, traceTree } from "../../bin/trace-tree.ts";

// A no-op sync of a scratch office, recorded with OFFICE_TRACE and cut to the spans whose subtree
// lasted 20 ms or more: three processes, the admission evaluator and the reader under the runs
// that started them.
const recorded = toolPath("test/repo/trace-tree.recorded.jsonl");

test("the tree shows each process under the run that started it, slowest children first, with self time", () => {
  const lines = traceTree(parseSpans(readFileSync(recorded, "utf8")), { min: 0 }).split("\n");
  const at = (text: string) => lines.findIndex(line => line.includes(text));

  expect(lines[0]).toBe("trace 8891447308a05396b9c35aff593319ee: 888.0 ms of spans, 37 spans in 3 processes");
  expect(lines[3]).toBe("    888.0      32.9  office sync (first, pid 3860736, started 59.4 ms before this span)");
  // worker.spawn ends once the evaluator starts; the run it started still counts against runEvaluator.
  expect(lines[at("worker.runEvaluator")]).toBe("    392.6       0.5        worker.runEvaluator");
  expect(lines[at("process.run office --package-admission") + 1]).toBe("    322.8       0.4              office (admission, pid 3860919, started 45.4 ms before this span)");
  expect(at("publication.publishPackages")).toBeLessThan(at("fullSync.step"));
  expect(at("office --full-sync (reader")).toBeGreaterThan(at("process.run office --package-reader"));
});

test("the summary gives self time by span name, time in child programs and each process's startup", () => {
  const text = traceTree(parseSpans(readFileSync(recorded, "utf8")), { min: 0 });

  expect(text).toContain("Self time by span name (top 15)\n  self ms  spans  name\n    156.0      2  inventory.installedPackages\n    150.1      2  process.run office\n");
  expect(text).toContain("Child programs (summed; runs that overlap count each)\n total ms   runs   longest  program\n    683.3      2      391.8  office\n     20.3      1       20.3  mise\n");
  expect(text).toContain("    888.0       59.4        0.0  first pid 3860736: office sync\n    322.8       45.4       20.3  admission pid 3860919: office\n    210.4       56.0        0.0  reader pid 3861321: office --full-sync");
});

test("bin/trace-tree hides spans shorter than --min, counting them, and refuses a wrong command line", () => {
  const cut = Bun.spawnSync([toolPath("bin/trace-tree"), recorded, "--min", "30"]);
  const output = cut.stdout.toString();

  expect(cut.exitCode).toBe(0);
  expect(output).toContain("(5 spans under 30 ms not shown)");
  expect(output.split("\n\nSelf time")[0]).not.toContain("office.readOfficeFields");

  const wrong = Bun.spawnSync([toolPath("bin/trace-tree"), recorded, "--depth", "2"]);

  expect([wrong.exitCode, wrong.stderr.toString()]).toEqual([2, "usage: bin/trace-tree <file> [--min <ms>] [--trace <id>]\n"]);
  expect(traceTree(parseSpans(readFileSync(recorded, "utf8")), { min: 0, trace: "absent" })).toBe("no spans of trace absent");
});
