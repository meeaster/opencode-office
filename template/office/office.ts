import { Effect } from "effect";
import { Office } from "@office/core";
import { Standard } from "@office/core/standard";
import { Executor } from "@office/core/executor";
import { Knowledge } from "@office/core/knowledge";
import { Browser } from "@office/core/browser";
import { CommitHooks } from "@office/core/commit-hooks";
import { SecretScanning } from "@office/core/secret-scanning";

export default Office.define(
  { name: "__OFFICE__" },
  Effect.gen(function* () {
    yield* Standard({ opencode: { server: { url: "http://127.0.0.1:49374" } } });
    yield* Executor();
    yield* Knowledge();
    yield* Browser();
    yield* CommitHooks();
    yield* SecretScanning();
  }),
);
