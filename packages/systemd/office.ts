import { Effect } from "effect";
import { Package, PackageError } from "@office/core/sdk";
import type { Problem } from "@office/core/sdk";
import { runningUnit, systemd } from "./handles.ts";
import { timerStatus, reconcileTimers, removeTimers } from "./timers.ts";
import { precheckUnits, reconcileUnits, removeUnits, unitStatus } from "./units.ts";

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
    const timers = yield* reconcileTimers(inputs);
    const lines = [...units.lines, ...units.pending.map(line => `pending: ${line}`), ...timers.lines];

    return yield* outcome("user units and timers", lines, [...units.failed, ...timers.failed]);
  }),
  check: inputs => Effect.gen(function* () {
    const problems: Array<Problem> = [...yield* unitStatus(inputs), ...yield* timerStatus(inputs)];

    return problems;
  }),
  down: ({ office, machineData }) => Effect.gen(function* () {
    const units = yield* removeUnits(office, machineData);
    const timers = yield* removeTimers(machineData);

    return yield* outcome("user units and timers", [...units.lines, ...timers.lines], [...units.failed, ...timers.failed]);
  }),
  applied: [runningUnit],
});
