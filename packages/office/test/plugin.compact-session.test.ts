import { expect, test } from "bun:test";
import { Effect, Schema } from "effect";
import { Agent, Tool } from "@opencode/plugin/effect";

import { MessageID, SessionID } from "../../../test/support/plugin-office.fixture.ts";
import { compactSessionTool } from "../plugin/compact-session.ts";

const caller: Tool.Context = {
  tool: { call: name => Effect.die(`unexpected tool call: ${name}`) },
  sessionID: Schema.decodeUnknownSync(SessionID)("ses_caller"),
  agent: Schema.decodeUnknownSync(Agent.ID)("build"),
  messageID: Schema.decodeUnknownSync(MessageID)("msg_caller"),
  id: Schema.decodeUnknownSync(Tool.CallID)("call_caller"),
  progress: () => Effect.void,
};

test("compact_session queues a compaction of the session that calls it, as a direct tool", async () => {
  const requests: Array<unknown> = [];
  const tool = compactSessionTool((input) => Effect.sync(() => { requests.push(input); }));

  expect(tool.options).toEqual({ codemode: false });
  expect(tool.input).toEqual({ type: "object", properties: {}, additionalProperties: false });
  expect(await Effect.runPromise(tool.execute({}, caller))).toEqual({ content: expect.stringContaining("queued") });
  expect(requests).toEqual([{ sessionID: "ses_caller", delivery: "queue" }]);
});

test("a compaction OpenCode refuses fails the call with its message", async () => {
  const refusal = new Error("Session not found: ses_caller");
  const tool = compactSessionTool(() => Effect.fail(refusal));
  const error = await Effect.runPromise(Effect.flip(tool.execute({}, caller)));

  expect(error).toEqual(new Tool.Error({ message: "Session not found: ses_caller", error: refusal }));
});
