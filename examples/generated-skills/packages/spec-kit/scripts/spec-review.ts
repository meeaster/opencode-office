// The postinstall `office up` runs with the applied Bun once jq is installed: it asks jq for the
// profile in the office's applied settings and writes the spec-review skill under the package's
// data folder. It imports `effect` from the office's own install. Bun gives a script no platform
// services, so its file and process work is Node's, inside named Effects.
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Config, Effect, Schema } from "effect";
import { appliedSettingsFile } from "@office/core/sdk/applied-settings";

class SpecReviewError extends Schema.TaggedError<SpecReviewError>()("SpecReviewError", { message: Schema.String }) {}

const failure = (error: unknown) => new SpecReviewError({ message: error instanceof Error ? error.message : String(error) });

const environment = Config.all({ tool: Config.String("OFFICE_TOOL"), root: Config.String("OFFICE_ROOT"), data: Config.String("OFFICE_PACKAGE_DATA") });

const skill = (profile: string) => `---
name: spec-review
description: Review a change against its approved specification.
---

Review profile: ${profile}

Read the approved specification and the diff. Call out each requirement the diff
doesn't meet, with a file path and an example of the behavior that differs.
`;

const readProfile = Effect.fn("specReview.readProfile")(function* (jq: string, settings: string) {
  return yield* Effect.try({ try: () => execFileSync(jq, ["-c", '.packages["spec-kit"].profile', settings], { encoding: "utf8" }).trim(), catch: failure });
});

const writeSkill = Effect.fn("specReview.writeSkill")(function* (folder: string, profile: string) {
  yield* Effect.try({
    try: () => {
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(folder, "SKILL.md"), skill(profile));
    },
    catch: failure,
  });
});

const main = Effect.gen(function* () {
  const { tool, root, data } = yield* environment.pipe(Effect.mapError(() => new SpecReviewError({ message: "run this script through office tools postinstall spec-kit" })));
  const profile = yield* readProfile(tool, yield* appliedSettingsFile(root));

  yield* writeSkill(join(data, "skills/spec-review"), profile);
});

await Effect.runPromise(main);
