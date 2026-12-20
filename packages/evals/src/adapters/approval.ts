import type { Limits } from "../core/dispatch.ts";
import { object } from "../core/parse.ts";
import { readFileSync } from "node:fs";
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
