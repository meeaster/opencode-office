import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const installerUrl = "https://opencode.ai/v2/install";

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

/** How the downloaded installer runs: with bash, without modifying PATH. */
export function installerCommand(file: string): Array<string> {
  return ["bash", file, "--no-modify-path"];
}

/** Downloads the installer to a temporary file and runs it there; its exit status. */
export async function install({ url = installerUrl, env = process.env }: { url?: string; env?: Record<string, string | undefined> } = {}): Promise<number> {
  const response = await fetch(url, { headers: { "user-agent": "office-opencode-package" } });
  const text = installerText(url, response.status, await response.text());
  const work = mkdtempSync(join(tmpdir(), "opencode-install-"));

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
      console.error(`OpenCode wasn't installed: its installer exited ${status}`);
      process.exit(status);
    }
  } catch (error) {
    console.error(`OpenCode wasn't installed: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
