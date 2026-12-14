import { Effect, Schema } from "effect";

export const Port = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65_535 }));

export const Settings = Schema.Struct({
  port: Port.annotate({ description: "Loopback port for the Office Desktop API" }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(47_831))),
  system_llvm: Schema.Boolean.annotate({
    description: "Whether an office on Ubuntu 24.04 amd64 under WSL gets Clang, LLD and LLVM 18 from Ubuntu's apt repository for the Windows build, which `office setup` offers to install once (mise asks for sudo)",
  }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
  runeSource: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^\//)).annotate({
    description: "Absolute path to a local Rune checkout for development; otherwise the build fetches the pinned revision",
  })),
});
