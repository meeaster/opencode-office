import type { Limits } from "../core/dispatch.ts";
import { object } from "../core/parse.ts";
import { mkdirSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { sha256 } from "../core/identity.ts";
import { atomic } from "./store.ts";

export class PlanMismatch extends Error {
  readonly name = "PlanMismatch";
}
const path = (key: string) =>
  join(
    process.env.XDG_CACHE_HOME || join(homedir(), ".cache"),
    "office-evals",
    "plans",
    key + ".json",
  );

// Only section hashes are cached for diagnostics. Authorization always
// compares against freshly resolved work, even if the cache is absent.
export function checkPlan(
  sections: {
    command: "run" | "grade";
    budget: number | null;
    bootstrap: number | null;
    limits: Limits;
    cases: Array<object>;
    variants: Array<object>;
    requests: Array<object>;
    judges: Array<object>;
    judgeConfig: Array<object>;
    reservations: Array<object>;
  },
  approved?: string,
) {
  const receipt = Object.fromEntries(
    Object.entries(sections).map(([key, value]) => [key, sha256(JSON.stringify(value))]),
  );
  const body = JSON.stringify(receipt);
  const id = sha256(body);
  if (approved === undefined) {
    atomic(path(id), body);
    return id;
  }
  if (approved !== id) {
    let changed = "previous preview unavailable";
    if (/^[0-9a-f]{64}$/.test(approved)) {
      try {
        const previous = readFileSync(path(approved), "utf8");
        if (sha256(previous) === approved) {
          const old = object(JSON.parse(previous));
          changed =
            "changed: " +
            Object.keys(receipt)
              .filter((key) => receipt[key] !== old[key])
              .join(", ");
        }
      } catch {
        /* The cache is disposable. */
      }
    }
    throw new PlanMismatch(
      `Plan mismatch (${changed}). Resolved ${id}. Preview again and obtain fresh owner approval.`,
    );
  }
  return id;
}

export function claimPlan(root: string, planId: string, runs: Set<string | undefined>) {
  const dir = join(root, "runs", ".locks");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const owned: Array<string> = [];
  function release() {
    for (const path of owned) {
      rmSync(path, { force: true });
    }
  }
  try {
    for (const run of runs) {
      const path = join(dir, `${run ?? "_new"}-${planId}.lock`);
      writeFileSync(path, String(process.pid), { flag: "wx", mode: 0o600 });
      owned.push(path);
    }
  } catch (error) {
    release();
    if (Error.isError(error) && "code" in error && error.code === "EEXIST") {
      throw new PlanMismatch(
        `Plan ${planId} already running or left a lock in runs/.locks. Check the owning PID before recovery.`,
      );
    }
    throw error;
  }
  return { [Symbol.dispose]: release };
}
