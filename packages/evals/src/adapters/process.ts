import { redact } from "./redaction.ts";
import { join } from "node:path";
import { spawn } from "node:child_process";
export function supervised(
  command: string,
  args: Array<string>,
  cwd: string,
  env: NodeJS.ProcessEnv,
) {
  const child = spawn(
    process.execPath,
    [
      "--no-env-file",
      "--config=/dev/null",
      join(import.meta.dir, "supervisor.ts"),
      String(process.pid),
      command,
      ...args,
    ],
    { cwd, env, detached: true, stdio: "pipe" },
  );
  function signal(name: NodeJS.Signals) {
    if (!child.pid) {
      return;
    }
    try {
      process.kill(-child.pid, name);
    } catch {
      // The group may already have exited.
    }
  }
  let escalation: ReturnType<typeof setTimeout> | undefined;
  function interrupt() {
    if (escalation) {
      return;
    }
    signal("SIGINT");
    escalation = setTimeout(() => signal("SIGKILL"), 1000);
  }
  child.once("exit", () => {
    clearTimeout(escalation);
    signal("SIGKILL");
  });
  return { child, interrupt };
}
export async function execute(
  command: string,
  args: Array<string>,
  cwd: string,
  env: NodeJS.ProcessEnv,
  seconds: number,
  stop?: AbortSignal,
  input = "",
  shouldInterrupt?: (stream: "stdout" | "stderr", chunk: string) => boolean,
  track?: (pid: number) => () => void,
) {
  const start = performance.now();
  stop?.throwIfAborted();
  const { child, interrupt } = supervised(command, args, cwd, env);
  stop?.addEventListener("abort", interrupt, { once: true });
  const release = child.pid ? track?.(child.pid) : undefined;
  let stdout = "",
    stderr = "",
    timedOut = false;
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    stdout += chunk;
    if (shouldInterrupt?.("stdout", chunk)) {
      interrupt();
    }
  });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    if (stderr.length < 8192) {
      stderr = (stderr + chunk).slice(0, 8192);
    }
    if (shouldInterrupt?.("stderr", chunk)) {
      interrupt();
    }
  });
  child.stdin.on("error", () => {}).end(input);
  const timer = setTimeout(() => {
    timedOut = true;
    interrupt();
  }, seconds * 1000);
  try {
    const exitCode = await new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    return {
      wallMs: Math.round(performance.now() - start),
      stdout,
      stderr: stderr.length === 8192 ? "[diagnostics truncated]" : redact(stderr).slice(-4096),
      timedOut,
      exitCode,
    };
  } finally {
    release?.();
    clearTimeout(timer);
    stop?.removeEventListener("abort", interrupt);
  }
}
