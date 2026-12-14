import { Effect, Schema } from "effect";

export const settingsSchema = Schema.Struct({
  opencode_in_wsl: Schema.Boolean.annotate({ description: "Turn on Hex's Labs switch opencode-in-wsl on office up, so Hex on Windows uses the OpenCode server in the default WSL distribution; false leaves the switch as it is" }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(true))),
  model: Schema.optionalKey(Schema.String.annotate({ description: "A Hex speech model id from hex model list, such as cohere_transcribe_2, that office up makes the selected one, downloading it when needed; unset leaves Hex's model alone" })),
  mcp: Schema.Boolean.annotate({ description: "Register Hex's read-only meetings MCP server (hex mcp) in OpenCode sessions on WSL" }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(true))),
});