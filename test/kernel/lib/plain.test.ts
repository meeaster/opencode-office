import { expect, test } from "bun:test";
import { Cause, Effect, Exit, Schema } from "effect";

import { plain, plainPromise } from "../../../src/lib/plain.ts";
import { OfficeError } from "../../../src/office.ts";
import { runExit } from "../../support/effect.ts";

function outcome(exit: Exit.Exit<unknown, unknown>) {
  if (Exit.isSuccess(exit)) return { value: exit.value };
  const error = Cause.squash(exit.cause);

  return { [Cause.hasFails(exit.cause) ? "failure" : "defect"]: error, message: error instanceof Error ? error.message : String(error) };
}

test("plain code reached from an Effect keeps a thrown OfficeError as the failure and dies on anything else", async () => {
  const office = new OfficeError("no office.yaml here");
  const bug = new TypeError("not a function");

  expect(outcome(await runExit(plain(() => 1)))).toEqual({ value: 1 });
  expect(outcome(await runExit(plain(() => { throw office; })))).toEqual({ failure: office, message: "no office.yaml here" });
  expect(outcome(await runExit(plain(() => { throw bug; })))).toEqual({ defect: bug, message: "not a function" });
  expect(outcome(await runExit(plainPromise(async () => 2)))).toEqual({ value: 2 });
  expect(outcome(await runExit(plainPromise(async () => { throw office; })))).toEqual({ failure: office, message: "no office.yaml here" });
  expect(outcome(await runExit(plainPromise(async () => { throw bug; })))).toEqual({ defect: bug, message: "not a function" });
});

test("OfficeError is a tagged error Effect code fails with, and plain code still throws it with its message alone", async () => {
  const thrown = new OfficeError("plain");
  const yielded = await runExit(Effect.gen(function* () {
    return yield* new OfficeError({ message: "typed" });
  }));
  const failure = Exit.isFailure(yielded) ? Cause.squash(yielded.cause) : undefined;

  expect(failure).toBeInstanceOf(OfficeError);
  expect(failure).toMatchObject({ _tag: "OfficeError", message: "typed" });
  expect({ instance: thrown instanceof Error, tag: thrown._tag, message: thrown.message, text: String(thrown) }).toEqual({ instance: true, tag: "OfficeError", message: "plain", text: "Error: plain" });
  expect(new OfficeError(undefined).message).toBe("");
  expect(Schema.decodeUnknownSync(OfficeError)({ _tag: "OfficeError", message: "decoded" })).toBeInstanceOf(OfficeError);
});
