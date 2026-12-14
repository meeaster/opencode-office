import { Effect, Schema, Stream } from "effect";
import { ChildProcess } from "effect/process";
import { resolveTool } from "@office/core/tools/applied";

const decode = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Struct({ data: Schema.Unknown })));

export const twg = Effect.fn("atlassian.read")(function* (dir: string, site: string, args: ReadonlyArray<string>) {
  const tool = yield* resolveTool(dir, { name: "twg", minimum: "1.5.0", bin: "twg" });
  if (tool.status !== "ready") {
    return yield* Effect.fail("tool");
  }
  const child = yield* ChildProcess.make(tool.path, [...args, "--site", site, "-o", "json", "--output-summary", "none"], {
    stdin: "ignore", stdout: "pipe", stderr: "ignore", extendEnv: true, env: { TWG_AGENT_DEFAULTS: "1" },
  });
  let bytes = 0;
  const output = child.stdout.pipe(
    Stream.tap(chunk => {
      bytes += chunk.length;
      return bytes > 32 * 1024 * 1024 ? Effect.fail("size") : Effect.void;
    }),
    Stream.decodeText,
    Stream.mkString,
  );
  const [text, exit] = yield* Effect.all([output, child.exitCode], { concurrency: 2 });
  if (exit !== 0) {
    return yield* Effect.fail("read");
  }
  return (yield* decode(text)).data;
}, Effect.scoped, effect => effect.pipe(Effect.mapError(() => "TWG unavailable. Check twg login and board access, then refresh.")));
