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
export const evalTemp = "/tmp/opencode";

function startTicks(pid: number) {
  const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  // Field 22 follows a parenthesized process name that can contain spaces and ')'.
  const ticks = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
  if (!/^\d+$/.test(ticks)) {
    throw Error("Missing process start time");
  }
  return ticks;
}
export function ownerMarker() {
  return `${process.pid}:${startTicks(process.pid)}`;
}
export function ownerGone(marker: string) {
  const [owner, ticks] = marker.split(":");
  const pid = Number(owner);
  if (!Number.isSafeInteger(pid) || pid < 1 || (ticks !== undefined && !/^\d+$/.test(ticks))) {
    return false;
  }
  try {
    const current = startTicks(pid);
    return ticks !== undefined && current !== ticks;
  } catch (error) {
    if (Error.isError(error) && "code" in error && error.code === "ENOENT") {
      return true;
    }
    throw error;
  }
}
export function temporaryRoot(kind: "home" | "server" | "workspace", base = evalTemp) {
  mkdirSync(base, { recursive: true, mode: 0o700 });
  const dir = mkdtempSync(join(base, `eval-${kind}-`));
  try {
    writeFileSync(join(dir, ".owner-pid"), ownerMarker(), {
      flag: "wx",
      mode: 0o600,
    });
    return dir;
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

export function sweepOrphans(base = evalTemp) {
  mkdirSync(base, { recursive: true, mode: 0o700 });
  for (const entry of readdirSync(base, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^eval-(?:home|server|workspace)-[\w-]+$/.test(entry.name)) {
      continue;
    }
    const dir = join(base, entry.name),
      marker = join(dir, ".owner-pid");
    try {
      const info = lstatSync(dir);
      if (!info.isDirectory() || info.uid !== process.getuid?.() || !lstatSync(marker).isFile()) {
        continue;
      }
      if (ownerGone(readFileSync(marker, "utf8"))) {
        rmSync(dir, { recursive: true, force: true });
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
