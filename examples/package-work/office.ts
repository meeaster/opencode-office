import { fileURLToPath } from "node:url";
import { Effect } from "effect";
import { Office } from "@office/core";
import { Standard } from "@office/core/standard";
import Mirrors from "@example/local/mirrors";

export default Office.define({ name: "package-work" }, Effect.gen(function* () {
  yield* Standard();
  yield* Mirrors({ mirrors: [
    { name: "local", url: fileURLToPath(new URL(".", import.meta.url)) },
    { name: "unconfigured" },
  ] });
}));
