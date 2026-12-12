import { Effect } from "effect";
import { Office } from "@office/core";
import { Standard } from "@office/core/standard";
import { Skills } from "@office/core/skills";
import NotesKit from "@example/local/notes-kit";
import SpecKit from "@example/local/spec-kit";

export default Office.define({ name: "generated-skills" }, Effect.gen(function* () {
  yield* Standard();
  yield* Skills({ enabled: ["meeting-notes", "spec-review"] });
  yield* NotesKit();
  yield* SpecKit({ profile: "release" });
}));
