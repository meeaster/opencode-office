// The `compact_session` tool: compacts the session that calls it. A direct tool, not a Code Mode
// one, since it acts on the calling session. The compaction is queued, so it runs once the
// current reply ends rather than in the middle of it.
import { Effect } from "effect";
import { Tool } from "@opencode/plugin/effect";
import type { Plugin } from "@opencode/plugin/effect";

type Compact = Plugin.Context["session"]["compact"];

export function compactSessionTool(compact: (input: Parameters<Compact>[0]) => Effect.Effect<unknown, unknown>): Tool.Info {
  return {
    name: "compact_session",
    description: "Compact this session: replace the conversation so far with a summary, freeing context. Use it when the user asks to compact the session. It runs once your current reply ends, so keep that reply short.",
    input: { type: "object", properties: {}, additionalProperties: false },
    options: { codemode: false },
    execute: (_input, context) => compact({ sessionID: context.sessionID, delivery: "queue" }).pipe(
      Effect.as({ content: "Compaction queued: this session is summarized once the current reply ends." }),
      // The tool error OpenCode makes of a rejected promise tool, so the caller reads the same failure.
      Effect.mapError(error => new Tool.Error({ message: error instanceof Error ? error.message : String(error), error })),
    ),
  };
}
