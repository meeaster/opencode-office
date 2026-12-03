import { execFileSync } from "node:child_process";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Whether `pid` is a live process: a zombie whose parent hasn't reaped it yet isn't. */
export function alive(pid: number): boolean {
  try {
    return !/^\d+ \(.*\) Z/.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch {
    return false;
  }
}

/**
 * A command that holds a named pipe until it and the child it starts both exit: `script` writes
 * the pipe, records `$$` and its child's pid on it, and waits. Tests can wait for EOF and for both recorded
 * processes to stop. With `ignoreTerm`, both ignore SIGTERM.
 */
export function hangingCommand(dir: string, { name = "hang", ignoreTerm = false } = {}) {
  const pipe = join(dir, `${name}.fifo`);
  const script = join(dir, `${name}.sh`);

  execFileSync("mkfifo", [pipe]);
  writeFileSync(script, `#!/bin/sh\n${ignoreTerm ? "trap '' TERM\n" : ""}exec 9>"${pipe}"\nsleep 300 &\necho "$$ $!" >&9\nwait\n`);
  chmodSync(script, 0o755);

  const reader = Bun.spawn(["cat", pipe], { stdout: "pipe", stderr: "inherit" });
  const text = reader.stdout.pipeThrough(new TextDecoderStream()).getReader();
  let seen = "";

  /** The script's pid and its child's, once it has started both. */
  const started = (async () => {
    while (!seen.includes("\n")) {
      const { value, done } = await text.read();

      if (done) {
        throw new Error(`${script} never started`);
      }
      seen += value;
    }

    return seen.trim().split(" ").map(Number);
  })();

  /** Whether every holder of the pipe exited within `ms` milliseconds. */
  const exitedWithin = async (ms: number) => {
    const deadline = performance.now() + ms;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const bound = new Promise<false>(resolve => {
      timer = setTimeout(() => resolve(false), ms);
    });
    const ended = Promise.race([(async () => {
      while (!(await text.read()).done) {
        // Drain the remaining output to EOF.
      }

      // Linux closes the descriptors before marking an exiting process as a zombie.
      const pids = await started;
      while (pids.some(alive)) {
        if (performance.now() >= deadline) {
          return false;
        }
        await Bun.sleep(5);
      }
      return true;
    })(), bound]);

    try {
      return await ended;
    } finally {
      clearTimeout(timer);
    }
  };

  /** Stops whatever is left of it, after a test that failed. */
  const cleanup = async () => {
    for (const pid of await started.catch(() => [])) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Already gone.
      }
    }
    reader.kill();
  };

  return { script, started, exitedWithin, cleanup };
}
