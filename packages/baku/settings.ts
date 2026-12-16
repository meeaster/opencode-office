import { Effect, Schema } from "effect";

export const settingsSchema = Schema.Struct({
  wsl_hip: Schema.Boolean.annotate({ description: "Install a private AMD HIP runtime and launch ba with Cycles HIP in WSL2" }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
  windows_blender: Schema.Union([Schema.Boolean, Schema.String]).annotate({ description: "Manage Windows Blender for Cycles HIP from WSL (true), use an existing WSL path to blender.exe, or disable (false)" }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
  hip_device: Schema.String.annotate({ description: "For Windows Blender, match part of the AMD GPU name, or leave empty to use all HIP devices" }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(""))),
});
