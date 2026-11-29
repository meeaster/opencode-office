// The `compact_session` tool: compacts the session that calls it. A direct tool, not a Code Mode
// one, since it acts on the calling session. The compaction is queued, so it runs once the
// current reply ends rather than in the middle of it.

import type { Plugin } from "@opencode/plugin";
import type { Info } from "@opencode/plugin/promise/tool";

export function compactSessionTool(compact: (input: Parameters<Plugin.Context["session"]["compact"]>[0]) => Promise<void>) {
  return {
    name: "compact_session",
    description: "Compact this session: replace the conversation so far with a summary, freeing context. Use it when the user asks to compact the session. It runs once your current reply ends, so keep that reply short.",
    input: { type: "object", properties: {}, additionalProperties: false },
    options: { codemode: false },
    execute: async (_input, context) => {
      await compact({ sessionID: context.sessionID, delivery: "queue" });

      return { content: "Compaction queued: this session is summarized once the current reply ends." };
    },
  } satisfies Info;
}
