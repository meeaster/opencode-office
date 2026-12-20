import type { Case, Check } from "../core/types.ts";
import { redact } from "./redaction.ts";
import { execute } from "./process.ts";
export async function runChecks(
  checks: Case["checks"],
  trialKey: string,
  cwd: string,
  output: string,
  checkDir: string,
  stop?: AbortSignal,
) {
  const results: Array<Check> = [];
  for (const check of checks) {
    const result = await execute(
      "sh",
      ["-c", check.command],
      cwd,
      { ...process.env, EVAL_OUTPUT: output, EVAL_CHECKS: checkDir },
      check.timeoutSeconds ?? 60,
      stop,
    );
    results.push({
      trialKey,
      id: check.id,
      status: result.timedOut ? "timed_out" : result.exitCode === 0 ? "passed" : "failed",
      wallMs: result.wallMs,
      output: redact(result.stdout + "\n" + result.stderr)
        .trimEnd()
        .slice(-4096),
    });
  }
  return results;
}
