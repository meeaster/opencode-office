import { join } from "node:path";
import { Effect } from "effect";
import { checkJobScript } from "../../packages/cron/effective.ts";
import { runJob } from "../../packages/cron/runner.ts";
import { updateReferences } from "../../packages/references/commands/update.ts";
import { withReporter } from "../commands/invocation.ts";
import { opencodeUpgradeJob, upgradeManagedOpenCode } from "../commands/opencode-upgrade.ts";
import { upgradeTools } from "../commands/upgrade.ts";
import { officeInfo } from "../lifecycle-inputs.ts";
import { OfficeError } from "../office.ts";
import { verifyInstallation } from "../project/receipt.ts";
import { readCompleted } from "./record.ts";
import { packageDigest } from "./stage.ts";

function route(args: ReadonlyArray<string>) {
  if (args.length === 3 && args[0] === "cron" && args[1] === "run") {
    return { kind: "script", id: args[2] } as const;
  }
  if (args.length === 2 && args[0] === "references" && args[1] === "update") {
    return { kind: "references", id: "package.references.update" } as const;
  }
  if (args.length === 1 && args[0] === "host-opencode-upgrade") {
    return { kind: "opencode", id: opencodeUpgradeJob } as const;
  }
  if (args.length === 2 && args[0] === "upgrade-tools" && args[1] === "--commit") {
    return { kind: "tools", id: "package.office.upgrade-tools" } as const;
  }
}

/** The arguments after "applied". A timer may outlive its job until the next office up. */
export const runAppliedJob = Effect.fn("application.runJob")(function* (dir: string, args: ReadonlyArray<string>) {
  const request = route(args);
  if (!request) {
    return yield* new OfficeError({ message: "Unknown applied job command; expected cron run <id>, references update, host-opencode-upgrade or upgrade-tools --commit" });
  }
  const record = yield* readCompleted(dir);
  const installation = yield* verifyInstallation(dir, record);
  if (installation.coreRevision !== record.coreRevision) {
    return yield* new OfficeError({ message: "Installed core revision differs from the applied revision; run office sync" });
  }
  const job = record.jobs.find(item => item.id === request.id);
  if (!job) {
    return yield* new OfficeError({ message: `cron ${request.id}: stale timer; this job is no longer enabled, run office up` });
  }

  const { office } = record;
  if (request.kind === "opencode") {
    return yield* upgradeManagedOpenCode(office);
  }
  if (request.kind === "tools") {
    yield* withReporter("upgrade-tools", office, reporter => Effect.gen(function* () {
      const stage = yield* reporter.stage("Tool pins", { key: "tools" });
      yield* upgradeTools(office, stage, { commit: true, applied: true, packages: record.toolInputs });
      yield* reporter.finish([]);
    }), {});
    return 0;
  }
  if (request.kind === "references") {
    yield* updateReferences({ office: officeInfo(office), args: [] });
    return 0;
  }

  const delivered = job.id.startsWith("package.");
  const folder = delivered ? join(dir, ".office/packages", job.owner) : dir;
  yield* checkJobScript(folder, job);
  if (delivered) {
    const receipt = record.deliveries[job.owner];
    const digest = yield* packageDigest(folder).pipe(Effect.mapError(error => new OfficeError({ message: `cron ${job.id}: ${error.message}; run office sync` })));
    if (!receipt || digest !== receipt) {
      return yield* new OfficeError({ message: `cron ${job.id}: delivered package differs from its receipt; repair and run office sync` });
    }
  }
  return yield* runJob(officeInfo(office), job);
}, Effect.mapError(error => new OfficeError({ message: error.message })));
