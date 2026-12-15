import { Effect, Stream } from "effect";
import { ChildProcess } from "effect/process";

export const serverUnitName = (name: string) => `office-${name}-pkg-opencode.server.service`;

export type Unit = { state: string; startup?: string; pid?: number };
export const unitState = Effect.fnUntraced(function* (unit: string) {
  const child = yield* ChildProcess.make("systemctl", ["--user", "show", unit, "--property=ActiveState,MainPID,UnitFileState,LoadState"], {
    stdin: "ignore", stdout: "pipe", stderr: "ignore",
  });
  const text = yield* Stream.mkString(Stream.decodeText(child.stdout));
  const fields = new URLSearchParams(text.trim().replaceAll("\n", "&"));
  if (fields.get("LoadState") === "not-found") {
    return { state: "not installed" };
  }
  if ((yield* child.exitCode) !== 0) {
    return { state: "unknown" };
  }
  const pid = Number(fields.get("MainPID"));
  return {
    state: fields.get("ActiveState") || "unknown", startup: fields.get("UnitFileState") || undefined,
    pid: Number.isSafeInteger(pid) && pid > 1 ? pid : undefined,
  };
}, Effect.scoped, Effect.timeout(1500), Effect.orElseSucceed((): Unit => ({ state: "unknown" })));
