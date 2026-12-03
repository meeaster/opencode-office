// Installs Codex's standalone launcher by running OpenAI's own installer,
// https://chatgpt.com/codex/install.sh, with no --release, so it installs the latest release: it
// downloads the release's package, checks it against the release's SHA-256 list, unpacks it into
// ~/.codex/packages/standalone/releases/, points that folder's `current` link at it and links
// ~/.local/bin/codex to `current`. The package's mise fragment (.office/mise/codex.toml) runs this
// when the launcher is missing (its postinstall hook) or on demand (`mise run codex:install`). From
// then on the package's daily job runs `codex update`; office never pins it.
//
// The installer appends a PATH line to a shell startup file unless its install folder is on PATH
// and no other Codex (npm, Bun, Homebrew) is the first `codex` on PATH, and has no switch for it.
// Office writes no startup file without consent, so the installer runs with that folder first on
// PATH and without the folders that hold another `codex`: its own checks then find nothing to add.
//
// It runs with nothing but Bun. Usage: bun install.ts
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const installerUrl = "https://chatgpt.com/codex/install.sh";

type Env = Record<string, string | undefined>;

/** The installer's text from its download, refusing anything but a shell script, such as an HTML error page. */
export function installerText(url: string, status: number, body: string): string {
  if (status !== 200) {
    throw new Error(`${url} answered ${status}`);
  }

  if (!body.startsWith("#!")) {
    throw new Error(`${url} didn't answer with a shell script`);
  }

  return body;
}

/** How the downloaded installer runs: with sh, as its first line asks, and no --release. */
export function installerCommand(file: string): Array<string> {
  return ["sh", file];
}

/** The folder the installer puts the launcher in, spelled as it spells it: CODEX_INSTALL_DIR, else ~/.local/bin. */
export function installDir(env: Env): string {
  if (env.CODEX_INSTALL_DIR) {
    return env.CODEX_INSTALL_DIR;
  }

  if (!env.HOME) {
    throw new Error("HOME isn't set");
  }

  return `${env.HOME}/.local/bin`;
}

/** Whether `dir` holds an executable file named codex, which `command -v codex` would find. */
export function holdsCodex(dir: string): boolean {
  try {
    const info = statSync(join(dir || ".", "codex"));

    return info.isFile() && (info.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

/**
 * The caller's environment as the installer gets it: its questions answered no
 * (CODEX_NON_INTERACTIVE), and PATH with the install folder first and without any other folder
 * that holds a `codex`, so the installer's PATH check passes and it finds no other Codex to warn
 * about, the two conditions under which it writes a shell startup file.
 */
export function installerEnvironment<E extends Env>(env: E, hasCodex: (dir: string) => boolean = holdsCodex) {
  const dir = installDir(env);
  const rest = (env.PATH ?? "").split(":").filter(entry => entry !== dir && !hasCodex(entry));

  return { ...env, CODEX_NON_INTERACTIVE: "1", PATH: [dir, ...rest].join(":") };
}

/** The line to print after an install when the caller's PATH lacks the install folder, else undefined. */
export function pathNotice(env: Env): string | undefined {
  const dir = installDir(env);

  if ((env.PATH ?? "").split(":").includes(dir)) {
    return undefined;
  }

  return `${dir} isn't on your PATH: add it in your shell's startup file to run codex by name (office didn't edit any)`;
}

/** Downloads the installer to a temporary file and runs it there; its exit status. */
export async function install({ url = installerUrl, env = process.env }: { url?: string; env?: Env } = {}): Promise<number> {
  const response = await fetch(url, { headers: { "user-agent": "office-codex-package" } });
  const text = installerText(url, response.status, await response.text());
  const work = mkdtempSync(join(tmpdir(), "codex-install-"));

  try {
    const file = join(work, "install.sh");

    writeFileSync(file, text, { mode: 0o600 });

    return Bun.spawnSync(installerCommand(file), { stdio: ["inherit", "inherit", "inherit"], env: installerEnvironment(env) }).exitCode;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  try {
    const status = await install();

    if (status !== 0) {
      console.error(`Codex wasn't installed: its installer exited ${status}`);
      process.exit(status);
    }

    const notice = pathNotice(process.env);

    if (notice !== undefined) {
      console.log(notice);
    }
  } catch (error) {
    console.error(`Codex wasn't installed: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
