import { Effect, Schema } from "effect";

import { OfficeError } from "../office.ts";
import type { Office } from "../office.ts";
import { requestOpenCode } from "../features/opencode/opencode-request.ts";
import { openDecodeOptions } from "../parse.ts";

const Entries = Schema.fromJsonString(Schema.Struct({ data: Schema.Array(Schema.Struct({ key: Schema.String, value: Schema.String })) }));

export const sessionInstructions = Effect.fn("session-instructions.read")(function* (office: Office, id: string) {
  if (!id.startsWith("ses_")) {
    return yield* new OfficeError({ message: "expected an OpenCode session ID starting with ses_" });
  }

  const answer = yield* requestOpenCode(office, "GET", `/api/experimental/session/${encodeURIComponent(id)}/instructions/entries`);

  if (answer.status === 404) {
    return yield* new OfficeError({ message: `no instruction-entry endpoint or session ${id} at ${answer.server}; check the session ID and server version` });
  }

  if (!answer.ok) {
    return yield* new OfficeError({ message: `OpenCode at ${answer.server} answered HTTP ${answer.status} when reading session instructions` });
  }

  const { data } = yield* Schema.decodeUnknownEffect(Entries)(answer.body, openDecodeOptions).pipe(
    Effect.mapError(() => new OfficeError({ message: `OpenCode at ${answer.server} did not return session instruction entries` })),
  );

  if (!data.length) {
    return `No stored instruction entries for ${id}.`;
  }

  return data.map(entry => `## ${entry.key}\n\n${entry.value}`).join("\n\n");
});
