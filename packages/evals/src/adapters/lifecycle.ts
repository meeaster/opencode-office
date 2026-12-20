import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
const temp = "/tmp/opencode";

export function temporaryRoot(kind: "home" | "server", base = temp) {
  mkdirSync(base, { recursive: true, mode: 0o700 });
  const dir = mkdtempSync(join(base, `eval-${kind}-`));
  try {
    writeFileSync(join(dir, ".owner-pid"), String(process.pid), { flag: "wx", mode: 0o600 });
    return dir;
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

export function sweepOrphans(base = temp) {
  mkdirSync(base, { recursive: true, mode: 0o700 });
  for (const entry of readdirSync(base, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^eval-(?:home|server)-[\w-]+$/.test(entry.name)) {
      continue;
    }
    const dir = join(base, entry.name),
      marker = join(dir, ".owner-pid");
    try {
      const info = lstatSync(dir);
      if (!info.isDirectory() || info.uid !== process.getuid?.() || !lstatSync(marker).isFile()) {
        continue;
      }
      const pid = Number(readFileSync(marker, "utf8"));
      if (!Number.isSafeInteger(pid) || pid < 1) {
        continue;
      }
      try {
        process.kill(pid, 0);
      } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ESRCH") {
          rmSync(dir, { recursive: true, force: true });
        }
      }
    } catch (error) {
      // A sibling may still be marking its root or finishing cleanup.
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
        throw error;
      }
    }
  }
}

export function jobLifetime() {
  const stop = new AbortController();
  const abort = () => stop.abort();
  process.on("SIGINT", abort);
  process.on("SIGTERM", abort);
  return {
    signal: stop.signal,
    dispose() {
      process.off("SIGINT", abort);
      process.off("SIGTERM", abort);
    },
  };
}
