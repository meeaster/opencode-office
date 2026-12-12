import { Effect } from "effect";
import { Office } from "@office/core";
import { Standard } from "@office/core/standard";
import { Skills } from "@office/core/skills";
import Routing from "@example/local/chatgpt-routing";
import MockExecutor from "@example/local/mock-executor";
import ReviewKit from "@example/local/review-kit";

export default Office.define({ name: "optional-integrations" }, Effect.gen(function* () {
  yield* Standard();
  yield* ReviewKit();
  yield* Routing({ routes: { gmail: "executor" }, executor: { app: true } });
  yield* Skills({ enabled: ["review-checklist"] });
  yield* MockExecutor();
}));
