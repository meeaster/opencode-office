import { Effect } from "effect";
import { Office } from "@office/core";

export default Office.define(
  { name: "__OFFICE__" },
  Effect.gen(function* () {
    yield* Office.Standard({ opencode: { server: { url: "http://127.0.0.1:49374" } } });
    // Optional Docker service. Remove this selection for an office without Executor.
    yield* Office.Executor();
    yield* Office.Knowledge();
    yield* Office.Browser();
    yield* Office.CommitHooks();
    yield* Office.SecretScanning();
  }),
);
