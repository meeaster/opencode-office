import { basename, dirname } from "node:path";

import { Effect } from "effect";

import { changeText } from "../../lib/change.ts";
import { sha256 } from "../../lib/hash.ts";
import { OfficeError } from "../../office.ts";
import type { Office } from "../../office.ts";
import { say } from "../../report/index.ts";
import { fileState, removeFile } from "../machine/owned-files.ts";
import { machineFolders } from "../machine/paths.ts";
import { claim, consentCommand, holdingRecord, ownedElsewhere, removeReceipt, replaceReceipt } from "../machine/record.ts";
import type { MachineFile, RealFile } from "../machine/record.ts";
import { ownershipProblem, removeUnit, running, writeUnit } from "../systemd/user-units.ts";
import { UserSystemd } from "../systemd/user-systemd.ts";
import { hostLayout } from "../tools/sfw.ts";
import { serverUnitPath } from "./host-server.ts";
import type { ServerPlan } from "./host-server.ts";

function managedFile(file: MachineFile): file is RealFile & { service: "opencode" } {
  return file.kind === "file" && file.service === "opencode";
}

/** `down`'s stop of the recorded server unit, which keeps its file and enablement. */
const stopServerFile = Effect.fnUntraced(function* (file: RealFile) {
  const unit = basename(file.path);
  const systemd = yield* UserSystemd;
  const { fragment } = yield* systemd.state(unit);

  if ((yield* fileState(file)) === "changed") {
    return yield* new OfficeError({ message: `${file.path} changed since office wrote it; office leaves it alone` });
  }

  if (fragment !== "" && fragment !== file.path) {
    return yield* new OfficeError({ message: `${unit} is loaded from ${fragment}, not the office's file` });
  }

  if (fragment === file.path) {
    yield* systemd.stop([unit]);
  }
});

export const requireServerConsent = Effect.fn("opencode.requireServerConsent")(function* (office: Office) {
  const current = yield* claim(office);

  if (current.kind === "other") {
    return yield* new OfficeError({ message: ownedElsewhere(current.record, (yield* machineFolders).machineRecord) });
  }

  if (current.kind === "free") {
    return yield* new OfficeError({ message: `managed OpenCode requires consent to manage the machine; run ${consentCommand}` });
  }

  return current.record;
});

/** How the recorded unit compares with `plan`: the same, still the recorded bytes but different (held while it runs), or missing or changed on disk. */
export type ServerUnitMatch = "current" | "pending" | "different";

export const matchesServerUnit = Effect.fn("opencode.matchesServerUnit")(function* (office: Office, plan: ServerPlan) {
  const current = yield* claim(office);
  const file = current.kind === "ours" ? current.record.files.find((entry) => managedFile(entry) && entry.path === plan.path) : undefined;

  if (file?.kind !== "file" || (yield* fileState(file)) !== "present") {
    return "different" satisfies ServerUnitMatch;
  }

  return (file.sha256 === sha256(plan.text) ? "current" : "pending") satisfies ServerUnitMatch;
});

/** The recorded launch paths, unchanged on disk. The upgrade does not plan or rewrite the unit. */
export const recordedUpgradeLaunch = Effect.fn("opencode.recordedUpgradeLaunch")(function* (office: Office) {
  const { files } = yield* requireServerConsent(office);
  const folders = yield* machineFolders;
  const unitPath = serverUnitPath(folders, office);
  const envPath = folders.envFile;
  const sfwPath = hostLayout(folders, "").sfw;
  const server = files.find((file) => managedFile(file) && file.path === unitPath);
  const env = files.find((file) => file.path === envPath && file.kind === "file");
  const sfw = files.find((file) => file.path === sfwPath && file.kind === "file");

  if (server?.kind !== "file" || server.program === undefined || (yield* fileState(server)) !== "present") {
    return yield* new OfficeError({ message: "the managed OpenCode unit needs to match the machine record; run office up first" });
  }

  if (env === undefined || (yield* fileState(env)) !== "present") {
    return yield* new OfficeError({ message: "the host environment needs to match the machine record; run office sync first" });
  }

  // An unreadable firewall counts as unavailable, which the upgrade names as its reason to refuse.
  const screened = office.socketFirewall && sfw !== undefined && (yield* fileState(sfw).pipe(Effect.orElseSucceed(() => undefined))) === "present" ? sfw.path : undefined;

  return { program: server.program, env: env.path, sfw: screened };
});

/** What `writeServerUnit` did: nothing to write, wrote and reloaded, or held a changed definition while the unit runs. */
export type ServerUnitWrite = "unchanged" | "written" | "held";

/**
 * Brings the managed server's unit file to `plan` through the one unit writer, its hash recorded in
 * the machine record. A running unit keeps its definition until `upgrade`; a written one is reloaded.
 */
export const writeServerUnit = Effect.fn("opencode.writeServerUnit")(function* (office: Office, plan: ServerPlan, { upgrade }: { upgrade: boolean }) {
  const record = yield* requireServerConsent(office);
  const { envFile } = yield* machineFolders;
  const env = record.files.find((file) => file.path === envFile);

  if (env === undefined || (yield* fileState(env)) !== "present") {
    return yield* new OfficeError({ message: `managed OpenCode needs the recorded environment file at ${envFile}; run office sync` });
  }
  const previous = record.files.find((entry) => entry.path === plan.path);

  if (previous !== undefined && !managedFile(previous)) {
    return yield* new OfficeError({ message: `${plan.path} isn't recorded as the managed OpenCode service` });
  }
  const state = yield* UserSystemd.use(systemd => systemd.state(plan.unit));
  const problem = yield* ownershipProblem(dirname(plan.path), basename(plan.path), previous?.sha256, state);

  if (problem !== undefined) {
    return yield* new OfficeError({ message: problem });
  }
  const present = previous !== undefined && (yield* fileState(previous)) === "present";
  const file: RealFile = { kind: "file", path: plan.path, package: null, service: "opencode", program: plan.program, sha256: sha256(plan.text) };
  const recordFile = () => replaceReceipt(record, file, previous);

  if (present && previous.sha256 === file.sha256) {
    if (previous.program !== file.program) {
      yield* recordFile();
    }

    return "unchanged" satisfies ServerUnitWrite;
  }

  if (present && running(state) && !upgrade) {
    return "held" satisfies ServerUnitWrite;
  }
  yield* writeUnit(dirname(plan.path), basename(plan.path), plan.text, { record: recordFile });
  yield* say(`${previous === undefined ? "wrote" : "updated"} ${file.path}`, "office: ");

  return "written" satisfies ServerUnitWrite;
}, holdingRecord);

/** Removes the recorded server unit through the writer: stopped, disabled and deleted while it is the recorded bytes. */
export const removeServerFile = Effect.fn("opencode.removeServerFile")(function* (file: MachineFile, missing: boolean) {
  if (!managedFile(file)) {
    return false;
  }

  const name = basename(file.path);
  const systemd = yield* UserSystemd;
  const state = yield* systemd.state(name);
  const problem = yield* ownershipProblem(dirname(file.path), name, file.sha256, state);

  if (problem !== undefined) {
    return yield* new OfficeError({ message: problem });
  }

  if (!missing) {
    yield* removeUnit(dirname(file.path), name);

    return true;
  }

  if (state.fragment === file.path) {
    yield* systemd.stop([name]);
  }
  yield* systemd.reload;

  return true;
});

export const stopRecordedServer = Effect.fn("opencode.stopRecordedServer")(function* (office: Office) {
  const current = yield* claim(office);

  if (current.kind !== "ours") {
    return;
  }

  for (const file of current.record.files) {
    if (managedFile(file)) {
      yield* stopServerFile(file);
    }
  }
});

/** `up` reconciles an installed server even when the option has just been removed. */
export const removeUnwantedServer = Effect.fn("opencode.removeUnwantedServer")(function* (office: Office) {
  const current = yield* claim(office);

  if (current.kind !== "ours") {
    return;
  }

  let record = current.record;
  const systemd = yield* UserSystemd;
  const removeOnManager = (file: MachineFile, missing: boolean) => removeServerFile(file, missing).pipe(Effect.provideService(UserSystemd, systemd));

  for (const file of current.record.files) {
    if (!managedFile(file) || (yield* isCurrentServerUnit(office, file))) {
      continue;
    }

    const result = yield* removeFile(file, obsoleteServerReason, removeOnManager);

    if (!result.removed) {
      return yield* new OfficeError({ message: result.line === undefined ? "" : changeText(result.line) });
    }

    record = yield* removeReceipt(record, file);

    const { line } = result;

    if (line !== undefined) {
      yield* say(changeText(line));
    }
  }
}, holdingRecord);

const obsoleteServerReason = "as office no longer manages this OpenCode unit";

export function serverRemovalReason(file: MachineFile): string | undefined {
  return managedFile(file) ? obsoleteServerReason : undefined;
}

export const isCurrentServerUnit = Effect.fn("opencode.isCurrentServerUnit")(function* (office: Office, file: MachineFile) {
  return managedFile(file) && office.opencode.managed !== undefined && file.path === serverUnitPath(yield* machineFolders, office);
});
