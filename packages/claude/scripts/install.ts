// Installs Claude Code's native launcher by running Anthropic's own installer,
// https://claude.ai/install.sh, with no target, so it installs the installer's default channel: it
// downloads the binary under ~/.claude/downloads/, checks it against the release manifest, and runs
// `claude install`, which keeps the binary in ~/.local/share/claude/versions/ and links
// ~/.local/bin/claude to it. The package's mise fragment (.office/mise/claude.toml) runs this when
// the launcher is missing (its postinstall hook) or on demand (`mise run claude:install`). From then
// on the package's daily job runs `claude update`; office never pins it.
//
// It runs with nothing but Bun. Usage: bun install.ts
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const installerUrl = "https://claude.ai/install.sh";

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

/** How the downloaded installer runs: with bash, as its first line asks, and no target. */
export function installerCommand(file: string): Array<string> {
  return ["bash", file];
}

/** Downloads the installer to a temporary file and runs it there; its exit status. */
export async function install({ url = installerUrl, env = process.env }: { url?: string; env?: Record<string, string | undefined> } = {}): Promise<number> {
  const response = await fetch(url, { headers: { "user-agent": "office-claude-package" } });
  const text = installerText(url, response.status, await response.text());
  const work = mkdtempSync(join(tmpdir(), "claude-install-"));

  try {
    const file = join(work, "install.sh");

    writeFileSync(file, text, { mode: 0o600 });

    return Bun.spawnSync(installerCommand(file), { stdio: ["inherit", "inherit", "inherit"], env }).exitCode;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  try {
    const status = await install();

    if (status !== 0) {
      console.error(`Claude Code wasn't installed: its installer exited ${status}`);
      process.exit(status);
    }
  } catch (error) {
    console.error(`Claude Code wasn't installed: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
