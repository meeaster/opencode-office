import { basename, join } from "node:path";
import { Console, Effect, Option, Result, Stdio, Stream } from "effect";
import { canonicalJson, readAppliedSettings } from "../../../sdk/applied-settings.ts";
import { readDesired, readSynced } from "../../../sdk/inspection.ts";
import { readMachine, serviceEnvironment } from "../../features/machine/record.ts";
import { UserSystemd } from "../../features/systemd/user-systemd.ts";
import { readApplied } from "../../features/tools/applied.ts";
import { runCommand } from "../../features/tools/process.ts";
import { verifyInstallation } from "../../project/install.ts";
import { regularText } from "../../project/policy.ts";
import { readCompose, readTimers } from "../../features/recovery/native.ts";
import { application, filesystemError, problem } from "../../launcher/records.ts";
import { unitReceipts } from "./units.ts";

const write = Effect.fnUntraced(function* (text: string) {
  yield* Stream.make(new TextEncoder().encode(text)).pipe(Stream.run((yield* Stdio.Stdio).stdout()));
});

export const passiveRead = Effect.fn("launcher.passiveRead")(function* (dir: string, words: ReadonlyArray<string>) {
  const [first, second, name] = words;
  if (first === "settings" && second === "get" && words.length === 3) {
    return yield* Console.log(canonicalJson(yield* readAppliedSettings(dir, name), 2));
  }
  if (first === "env" && second === "host-service" && words.length === 3) {
    return yield* write(yield* serviceEnvironment({ dir, name }));
  }
  if (first !== "executor" || second !== "token" || words.length !== 2) {
    return yield* problem("Expected settings get <package>, env host-service <name>, or executor token");
  }
  if (process.stdout.isTTY) {
    return yield* problem("office executor token must be piped to a program, not a terminal");
  }
  const { state } = yield* application(dir);
  const text = yield* regularText(join(state, "office-executor.env"));
  const token = text?.split("\n").find(line => line.startsWith("EXECUTOR_TOKEN="))?.slice("EXECUTOR_TOKEN=".length);
  if (!token?.trim()) {
    return yield* problem("No recorded Executor token; run office setup");
  }
  yield* write(token);
}, Effect.catchTag("PlatformError", filesystemError));

export const status = Effect.fn("launcher.status")(function* (dir: string, json: boolean) {
  const [installed, synced, desired, applied, machine, compose, timers] = yield* Effect.all([
    Effect.result(verifyInstallation(dir)), Effect.option(readSynced(dir)), Effect.option(readDesired(dir)),
    Effect.result(application(dir, false)), Effect.result(readMachine()), Effect.result(readCompose(dir)), Effect.result(readTimers(dir)),
  ], { concurrency: 6 });
  const running: Array<string> = [];
  const names: Array<string> = [];
  const errors: Array<string> = [];
  if (Result.isFailure(machine)) {
    errors.push(machine.failure.message);
  } else if (machine.success?.office.dir === dir) {
    for (const file of machine.success.files) {
      if (file.kind === "file" && file.service) {
        names.push(basename(file.path));
      }
    }
  }
  if (Result.isFailure(timers)) {
    errors.push(timers.failure.message);
  } else if (timers.success) {
    for (const file of Object.values(timers.success.owners).flat()) {
      if (file.path.endsWith(".timer")) {
        names.push(basename(file.path));
      }
    }
  }
  if (Result.isFailure(compose)) {
    errors.push(compose.failure.message);
  } else if (compose.success) {
    const { project } = compose.success;
    const containers = yield* runCommand(["docker", "ps", "--filter", `label=com.docker.compose.project=${project}`, "--format", "{{.Names}}"], { timeout: 5000 });
    if (containers.status) {
      errors.push(`Cannot inspect Compose project ${project}`);
    } else {
      running.push(...containers.stdout.split("\n").filter(Boolean));
    }
  }
  const office = Result.getSuccess(compose).pipe(Option.getOrUndefined) ?? Result.getSuccess(applied).pipe(Option.getOrUndefined)
    ?? Result.getSuccess(timers).pipe(Option.getOrUndefined);
  const tools: Array<string> = [];
  if (office) {
    const active = yield* Effect.result(readApplied(office));
    if (Result.isFailure(active)) {
      errors.push(active.failure.message);
    } else {
      for (const [name, tool] of active.success.tools) {
        tools.push(`${name}@${tool.version}`);
      }
    }
    const receipts = yield* Effect.result(unitReceipts(office));
    if (Result.isFailure(receipts)) {
      errors.push(receipts.failure.message);
    } else {
      names.push(...receipts.success.map(item => item.name));
    }
  }
  const systemd = yield* UserSystemd;
  for (const name of names) {
    const state = yield* Effect.result(systemd.state(name));
    if (Result.isFailure(state)) {
      errors.push(state.failure.message);
    } else if (state.success.active === "active") {
      running.push(name);
    }
  }
  const report = {
    installation: Result.isSuccess(installed) ? `verified ${installed.success.coreRevision}` : installed.failure.message,
    desired: Option.isNone(desired) ? "not observed" : desired.value.ok ? "observed" : `failed during ${desired.value.phase}`,
    synced: Result.isSuccess(applied) ? `${applied.success.phase} ${applied.success.coreRevision}` : applied.failure.message,
    fullSync: Option.getOrUndefined(synced)?.fullSync ?? "unknown",
    warnings: Option.getOrUndefined(synced)?.warnings ?? "unknown",
    tools, running, errors,
  };
  yield* Console.log(json ? JSON.stringify(report) : [
    `Installation: ${report.installation}`, `Desired: ${report.desired}`, `Synced: ${report.synced} (full sync: ${report.fullSync})`,
    `Sync warnings: ${report.warnings}`, `Applied tools: ${tools.join(", ") || "none observed"}`,
    `Running: ${running.join(", ") || "none observed"}`, ...errors,
  ].join("\n"));
});
