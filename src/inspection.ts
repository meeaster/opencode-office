import { Clock, Effect, Schema } from "effect";
import { Desired, Synced, inspectionFile, inspectionFingerprint, inspectionLimit } from "../sdk/inspection.ts";
import { atomicWrite } from "./lib/atomic-write.ts";
import { OfficeError } from "./office-error.ts";

export { inspectionFingerprint };
export type { InspectionJob, InspectionPackage } from "../sdk/inspection.ts";

type Input<T> = T extends unknown ? Omit<T, "format" | "time"> : never;
export type Observation = Input<Desired>;
export type Application = Input<Synced>;

function writer<A>(kind: "desired" | "synced", schema: Schema.Decoder<A>) {
  const decode = Schema.decodeUnknownEffect(schema);
  return Effect.fn(`inspection.write.${kind}`)(function* (dir: string, input: Input<A>) {
    const path = yield* inspectionFile(dir, kind);
    // Decode into the public shape: callers can pass richer rows, including scripts.
    const data = yield* decode({ ...input, format: 1, time: yield* Clock.currentTimeMillis });
    const text = JSON.stringify(data) + "\n";
    if (Buffer.byteLength(text) > inspectionLimit) {
      return yield* new OfficeError({ message: `${kind} projection exceeds ${inspectionLimit} bytes` });
    }
    yield* atomicWrite(path, text);
  }, Effect.catchTags({
    SchemaError: () => Effect.fail(new OfficeError({ message: `Invalid ${kind} inspection data` })),
    InspectionError: error => Effect.fail(new OfficeError({ message: error.message })),
  }));
}

const desired = writer("desired", Desired);
export const writeDesired = Effect.fn("inspection.observe")(function* (dir: string, input: Observation) {
  if (input.ok || input.fingerprint) {
    return yield* desired(dir, input);
  }
  const fingerprint = yield* inspectionFingerprint(dir).pipe(Effect.orElseSucceed(() => undefined));
  yield* desired(dir, fingerprint ? { ...input, fingerprint } : input);
});

export const writeSynced = writer("synced", Synced);
