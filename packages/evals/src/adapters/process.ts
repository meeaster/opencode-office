import { spawn } from "node:child_process";
export async function execute(
  command: string,
  args: Array<string>,
  cwd: string,
  env: NodeJS.ProcessEnv,
  seconds: number,
  input = "",
  shouldInterrupt?: (stream: "stdout" | "stderr", chunk: string) => boolean,
  track?: (pid: number) => () => void,
) {
  const start = performance.now();
  const child = spawn(command, args, { cwd, env, detached: true, stdio: "pipe" });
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
    stderr = (stderr + chunk).slice(-4096);
    if (shouldInterrupt?.("stderr", chunk)) {
      interrupt();
    }
  });
  child.stdin.on("error", () => {}).end(input);
  let escalation: ReturnType<typeof setTimeout> | undefined;
  function signal(name: NodeJS.Signals) {
    if (child.pid) {
      try {
        process.kill(-child.pid, name);
      } catch {
        child.kill(name);
      }
    }
  }
  function interrupt() {
    if (escalation) {
      return;
    }
    // The personal CLI needs a chance to interrupt its session on the shared server.
    signal("SIGINT");
    escalation = setTimeout(() => signal("SIGKILL"), 1000);
  }
  const timer = setTimeout(() => {
    timedOut = true;
    interrupt();
  }, seconds * 1000);
  try {
    const exitCode = await new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    return { wallMs: Math.round(performance.now() - start), stdout, stderr, timedOut, exitCode };
  } finally {
    release?.();
    clearTimeout(timer);
    clearTimeout(escalation);
  }
}
