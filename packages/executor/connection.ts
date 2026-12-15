import { join } from "node:path";
import { Redacted, Schema } from "effect";

export const connectionFile = ".office/executor/connection.json";
export const Pointer = Schema.fromJsonString(Schema.Struct({
  url: Schema.String.check(Schema.isPattern(/^http:\/\/localhost:\d+$/)),
  envFile: Schema.String.check(Schema.isPattern(/^\//)),
}));

export function pointer(machineData: string, port: number) {
  return { url: `http://localhost:${port}`, envFile: join(machineData, "office-executor.env") };
}

export function keyFrom(text: string) {
  const token = /^EXECUTOR_TOKEN=(.*)$/m.exec(text)?.[1];
  return token?.trim() ? Redacted.make(token) : undefined;
}
