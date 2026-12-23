import type { Limits } from "../core/dispatch.ts";
import { object } from "../core/parse.ts";
import { ownerGone, ownerMarker } from "./lifecycle.ts";
import {
  mkdtempSync,
  readdirSync,
  renameSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  readFileSync,
} from "node:fs";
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
    command: "run" | "grade" | "reference";
    budget: number | null;
    bootstrap: number | null;
    limits: Limits;
    resources?: Array<object>;
    caseOrder: Array<object>;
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
      `Plan mismatch (${changed}). Resolved ${id}. Stop and check a fresh preview against the authorized work.`,
    );
  }
  return id;
}

// A directory rename publishes a complete marker and cannot replace a nonempty
// claim. Competing reclaimers remove only the exact dead owner's marker.
function claim(dir: string, run: string, planId: string) {
  const lock = join(dir, run + ".lock");
  const staging = mkdtempSync(join(dir, ".claim-"));
  try {
    writeFileSync(join(staging, `${ownerMarker()}:${planId}`), "", { mode: 0o600 });
    for (;;) {
      try {
        renameSync(staging, lock);
        return () => {
          renameSync(lock, staging);
          rmSync(staging, { recursive: true });
        };
      } catch (error) {
        if (
          !Error.isError(error) ||
          !("code" in error) ||
          (error.code !== "ENOTEMPTY" && error.code !== "EEXIST")
        ) {
          throw error;
        }
      }
      let entries;
      try {
        entries = readdirSync(lock);
      } catch (error) {
        if (Error.isError(error) && "code" in error && error.code === "ENOENT") {
          continue;
        }
        throw error;
      }
      if (!entries.length) {
        continue;
      }
      const [marker] = entries;
      const match = /^(\d+:\d+):([a-f0-9]{64})$/.exec(marker);
      if (entries.length !== 1 || !match) {
        throw Error(`Invalid lock for run ${run}`);
      }
      const [, owner, active] = match;
      if (!ownerGone(owner)) {
        throw new PlanMismatch(
          `Run ${run} already running under plan ${active}; refusing plan ${planId}.`,
        );
      }
      rmSync(join(lock, marker), { force: true });
    }
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    throw error;
  }
}

export function tryClaimCapacity(dir: string) {
  try {
    return claim(dir, "capacity", sha256(crypto.randomUUID()));
  } catch (error) {
    if (Error.isError(error) && error.name === "PlanMismatch") {
      return;
    }
    throw error;
  }
}

export function claimAuditLedger(dir: string) {
  try {
    const release = claim(dir, "ledger", sha256(crypto.randomUUID()));
    return { [Symbol.dispose]: release };
  } catch (error) {
    if (Error.isError(error) && error.name === "PlanMismatch") {
      throw Error("Another writer is updating the audit ledger. Retry after it finishes.", {
        cause: error,
      });
    }
    throw error;
  }
}

export function claimReferencePass(folder: string, pass: string, planId: string, runId: string) {
  const claims = join(folder, "claims");
  mkdirSync(claims, { recursive: true, mode: 0o700 });
  try {
    writeFileSync(
      join(claims, pass + ".json"),
      JSON.stringify({ pass, planId, runId, at: Date.now() }),
      { flag: "wx", mode: 0o600 },
    );
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "EEXIST") {
      throw new PlanMismatch(
        "Reference pass already claimed. A repeat requires a new --pass and checked plan.",
      );
    }
    throw error;
  }
}

export function claimPlan(root: string, planId: string, runs: ReadonlySet<string>) {
  const dir = join(root, "runs", ".locks");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const owned: Array<() => void> = [];
  function release() {
    for (const unlock of owned) {
      unlock();
    }
  }
  try {
    for (const run of runs) {
      owned.push(claim(dir, run, planId));
    }
  } catch (error) {
    release();
    throw error;
  }
  return { [Symbol.dispose]: release };
}
