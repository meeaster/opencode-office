import { Effect, Result } from "effect";
import { Applied, Package, PackageError } from "@office/core/sdk";
import type { Problem } from "@office/core/sdk";
import { runningUnit, systemd } from "./handles.ts";
import { timerStatus, reconcileTimers, removeTimers } from "./timers.ts";
import { precheckUnits, reconcileUnits, removeUnits, runningUnit as running, unitStatus } from "./units.ts";

/** Fails naming every failure after the lines were said, or succeeds with the lines. */
function outcome(what: string, lines: ReadonlyArray<string>, failed: ReadonlyArray<string>) {
  return failed.length ? Effect.fail(new PackageError({ message: `${what}: ${[...lines, ...failed].join("; ")}` })) : Effect.succeed([...lines]);
}

export default Package.define({
  setup: ctx => Effect.gen(function* () {
    yield* ctx.registry(systemd.userUnits);
    yield* ctx.registry(systemd.timers);
  }),
  // Before any service starts: declarations it can't use, destinations it doesn't own, and consent.
  requireResolved: inputs => inputs.phase === "up" ? precheckUnits(inputs) : Effect.void,
  up: inputs => Effect.gen(function* () {
    const units = yield* reconcileUnits(inputs, { upgrade: inputs.upgrade === true });
    const unitLines = [...units.lines, ...units.pending.map(line => `pending: ${line}`)];

    // A unit that failed to start stops up before any timer is enabled.
    if (units.failed.length) {
      return yield* outcome("user units", unitLines, units.failed);
    }
    const timers = yield* reconcileTimers(inputs);

    return yield* outcome("user timers", [...unitLines, ...timers.lines], timers.failed);
  }),
  check: inputs => Effect.gen(function* () {
    const problems: Array<Problem> = [...yield* unitStatus(inputs), ...yield* timerStatus(inputs)];

    return problems;
  }),
  // Units and timers are cleaned up independently: one's failure doesn't keep the other.
  down: ({ office, machineData }) => Effect.gen(function* () {
    const results = [yield* Effect.result(removeUnits(office, machineData)), yield* Effect.result(removeTimers(office, machineData))];
    const lines = results.flatMap(result => Result.isSuccess(result) ? result.success.lines : []);
    const failed = results.flatMap(result => Result.isSuccess(result) ? result.success.failed : [result.failure.message]);

    return yield* outcome("user units and timers", lines, failed);
  }),
  applied: [Applied.provide(runningUnit, (inputs, id) => running(inputs, id))],
});
