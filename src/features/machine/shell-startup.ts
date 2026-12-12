import { basename, dirname, isAbsolute, join } from "node:path";
import { Effect, FileSystem } from "effect";
import type { PlatformError } from "effect";

import { shell, zdotdir as zdotdirVariable } from "../../lib/env.ts";
import { OfficeError } from "../../office.ts";
import { machineFolders } from "./paths.ts";
import { sourceLine } from "./host-env.ts";
import { shellQuote } from "../tools/sfw.ts";

type Shell = "bash" | "zsh";

export const interactiveShell = Effect.fn("machine.interactiveShell")(function* () {
  const fs = yield* FileSystem.FileSystem;
  // Outside Linux there is no /proc, so the user's configured shell decides.
  const parent = (yield* fs.readFileString(`/proc/${process.ppid}/comm`).pipe(Effect.orElseSucceed(() => ""))).trim();
  const name = ["bash", "zsh", "fish", "dash", "csh", "tcsh", "sh", "ksh"].includes(parent) ? parent : basename(yield* shell);

  return name === "bash" || name === "zsh" ? name : undefined;
});

type Hit = { kind: "mise" | "office" | "startup"; index: number; direct: boolean };

/** Follow literal source commands without executing the user's startup code. */
const inspect = (lines: Array<string>, shell: Shell, home: string, envFile: string, seen: Set<string>, startup?: string): Effect.Effect<Array<Hit>, PlatformError.PlatformError, FileSystem.FileSystem> => Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const hits: Array<Hit> = [];

  for (const [index, raw] of lines.entries()) {
    if (startup && raw.trim() === startupLine(startup)) {
      hits.push({ kind: "startup", index, direct: true });
      continue;
    }
    const line = raw.trim().replace(/\s+#.*$/, "");

    if (line.startsWith("#")) {
      continue;
    }

    if (/\beval\s+/.test(line) && new RegExp(`\\bmise['"]?\\s+activate\\b[^;&|]*\\b${shell}\\b`).test(line)) {
      hits.push({ kind: "mise", index, direct: true });
    }

    const source = /(?:^|&&\s*)(?:source|\.)\s+(?:"([^"]+)"|'([^']+)'|([^\s;]+))\s*;?$/.exec(line);

    if (!source) {
      continue;
    }

    const path = (source[1] ?? source[2] ?? source[3]).replace(/^(?:~|\$HOME|\$\{HOME\})(?=\/)/, () => home);

    if (path === startup) {
      hits.push({ kind: "startup", index, direct: true });
    } else if (path === envFile) {
      hits.push({ kind: "office", index, direct: true });
    } else if (isAbsolute(path) && (yield* fs.stat(path).pipe(Effect.map(info => info.type === "File"), Effect.orElseSucceed(() => false)))) {
      const key = yield* fs.realPath(path);

      if (seen.has(key)) {
        continue;
      }

      seen.add(key);

      for (const hit of yield* inspect((yield* fs.readFileString(key)).split("\n"), shell, home, envFile, seen, startup)) {
        hits.push({ ...hit, index, direct: false });
      }
      seen.delete(key);
    }
  }

  return hits;
});

export function startupLine(path: string) {
  return `[ -r ${shellQuote(path)} ] && source ${shellQuote(path)}`;
}

/** Returns whether setup still needs to show manual instructions. */
export const configureStartup = Effect.fn("machine.configureStartup")(function* (shell: Shell, mise: string, ask?: (question: string) => Effect.Effect<string>, startup?: string) {
  const fs = yield* FileSystem.FileSystem;
  const { home, envFile } = yield* machineFolders;
  const zdotdir = yield* zdotdirVariable;
  const file = shell === "bash" ? join(home, ".bashrc") : join(zdotdir || home, ".zshrc");

  // Bytes, so a byte order mark the user's file starts with stays when office rewrites it.
  const read = Effect.gen(function* () {
    return (yield* fs.exists(file).pipe(Effect.orElseSucceed(() => false))) ? new TextDecoder("utf-8", { ignoreBOM: true }).decode(yield* fs.readFile(file)) : "";
  });

  const before = yield* read;
  const newline = before.includes("\r\n") ? "\r\n" : "\n";
  const lines = before.split(newline);

  if (lines.at(-1) === "") {
    lines.pop();
  }

  const seen = new Set((yield* fs.exists(file).pipe(Effect.orElseSucceed(() => false))) ? [yield* fs.realPath(file)] : []);
  const hits = yield* inspect(lines, shell, home, envFile, seen, startup);
  const office = hits.find((hit) => hit.kind === "office");
  const activation = hits.findLast((hit) => hit.kind === "mise");
  const activate = `eval "$(${mise === "mise" ? mise : shellQuote(mise)} activate ${shell})"`;
  const source = yield* sourceLine();
  let change: string;

  if (startup) {
    const existing = hits.filter(hit => hit.kind === "startup");
    if (activation) {
      // Mise captures its executable. Keep plain activation, but put the wrappers first.
      if (!activation.direct || hits.filter(hit => hit.kind === "mise").length > 1 ||
          lines[activation.index] !== 'eval "$(mise activate zsh)"') {
        return true;
      }
      const wrapped = office && hits.indexOf(office) < hits.indexOf(activation);
      if (existing.length > 0) {
        return !wrapped || existing.length > 1 || hits.indexOf(existing[0]) < hits.indexOf(activation);
      }
      if (!wrapped) {
        lines.splice(activation.index, 0, source);
      }
      change = `load the office environment before mise and source ${startup} afterwards`;
    } else {
      if (existing.length > 0) {
        return existing.length > 1;
      }
      change = `source ${startup} for mise and the office environment`;
    }
    lines.push(startupLine(startup));
  } else if (office && activation) {
    if (hits.indexOf(office) > hits.indexOf(activation)) {
      return false;
    }

    // Never move a user's conditional, or a source command that loads other settings.
    if (!office.direct || lines[office.index] !== source) {
      return true;
    }
    lines.splice(office.index, 1);
    lines.push(source);
    change = "move the office environment after mise activation";
  } else if (office) {
    lines.splice(office.index, 0, activate);
    change = "add mise activation before the existing office environment";
  } else {
    if (!activation) {
      lines.push(activate);
    }
    lines.push(source);
    change = activation ? "add the office environment after mise activation" : "add mise activation and then the office environment";
  }

  if (!ask || (yield* ask(`Detected ${shell}. Update ${file} to ${change}? [yes/no]`)) !== "yes") {
    return true;
  }

  if ((yield* read) !== before) {
    return yield* new OfficeError({ message: `${file} changed during setup; rerun setup to use the new contents` });
  }
  yield* fs.makeDirectory(dirname(file), { recursive: true });
  yield* fs.writeFileString(file, lines.join(newline) + newline);

  return false;
}, Effect.catchTag("PlatformError", error => Effect.fail(new OfficeError({ message: error.message }))));
