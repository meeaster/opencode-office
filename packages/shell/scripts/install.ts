import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { archives, marker, release } from "../pins.ts";

const required = [
  "ohmyzsh/oh-my-zsh.sh",
  "ohmyzsh/plugins/git/git.plugin.zsh",
  "ohmyzsh/custom/themes/powerlevel10k/powerlevel10k.zsh-theme",
  "ohmyzsh/custom/plugins/zsh-autosuggestions/zsh-autosuggestions.plugin.zsh",
  "ohmyzsh/custom/plugins/zsh-bat/zsh-bat.plugin.zsh",
  "ohmyzsh/custom/plugins/fast-syntax-highlighting/fast-syntax-highlighting.plugin.zsh",
  "ohmyzsh/custom/plugins/fast-syntax-highlighting/share/free_theme.zsh",
];

const p10kDir = "ohmyzsh/custom/themes/powerlevel10k";

function gitstatus(dir: string) {
  const system = execFileSync("uname", ["-s"], { encoding: "utf8" }).trim().toLowerCase();
  const arch = execFileSync("uname", ["-m"], { encoding: "utf8" }).trim().toLowerCase();
  const info = readFileSync(join(dir, p10kDir, "gitstatus/install.info"), "utf8");
  for (const line of info.split("\n")) {
    const fields = /^uname_s_glob="([^"]+)";\s*uname_m_glob="([^"]+)";\s*file="([^"]+)";\s*version="([^"]+)";\s*sha256="([0-9a-f]{64})";/.exec(line.trim());
    if (fields && fields[1] === system && fields[2] === arch) {
      return { file: fields[3].replace("${uname_s}", system).replace("${uname_m}", arch), version: fields[4], sha256: fields[5] };
    }
  }
  throw new Error(`No official gitstatusd for ${system} ${arch}`);
}

async function extract(url: string, sha256: string, dir: string, args: Array<string>) {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`${url}: HTTP ${response.status}`);
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (createHash("sha256").update(bytes).digest("hex") !== sha256) {
    throw new Error(`SHA-256 mismatch: ${url}`);
  }
  mkdirSync(dir, { recursive: true });
  execFileSync("tar", ["-xzf", "-", "-C", dir, "--no-same-owner", ...args], { input: bytes });
}

function releaseRecord(daemon: ReturnType<typeof gitstatus>) {
  return JSON.stringify({ release, archives, gitstatusd: daemon }) + "\n";
}

function verify(dir: string) {
  const daemon = gitstatus(dir);
  for (const path of [...required, marker, "release.json"]) {
    if (!statSync(join(dir, path)).isFile()) {
      throw new Error(`Missing ${path}`);
    }
  }
  const record = readFileSync(join(dir, marker), "utf8");
  if (record !== releaseRecord(daemon)) {
    throw new Error(`Wrong release in ${dir}`);
  }
  execFileSync(join(dir, p10kDir, "gitstatus/usrbin", daemon.file), ["--version"]);
}

function setWritable(path: string, writable: boolean): void {
  const stat = lstatSync(path);

  if (stat.isSymbolicLink()) {
    return;
  }

  if (writable) {
    chmodSync(path, stat.mode | 0o200);
  }

  if (stat.isDirectory()) {
    for (const entry of readdirSync(path)) {
      setWritable(join(path, entry), writable);
    }
  }

  if (!writable) {
    chmodSync(path, stat.mode & ~0o222);
  }
}

async function stage(releases: string, target: string) {
  const dir = mkdtempSync(join(releases, ".staging-"));
  try {
    for (const { repo, commit, into, sha256 } of archives) {
      await extract(`https://codeload.github.com/${repo}/tar.gz/${commit}`, sha256, join(dir, into), ["--strip-components=1"]);
    }
    const daemon = gitstatus(dir);
    const bin = join(dir, p10kDir, "gitstatus/usrbin");
    await extract(`https://github.com/romkatv/gitstatus/releases/download/${daemon.version}/${daemon.file}.tar.gz`, daemon.sha256, bin, [daemon.file]);
    chmodSync(join(bin, daemon.file), 0o755);
    writeFileSync(join(dir, marker), releaseRecord(daemon));
    symlinkSync(marker, join(dir, "release.json"));
    verify(dir);
    setWritable(dir, false);
    renameSync(dir, target);
  } finally {
    if (existsSync(dir)) {
      setWritable(dir, true);
      rmSync(dir, { recursive: true });
    }
  }
}

export async function install(root: string) {
  const releases = join(root, "releases");
  const name = `zsh-${release}`;
  const target = join(releases, name);
  mkdirSync(releases, { recursive: true });
  if (existsSync(target)) {
    verify(target);
  } else {
    await stage(releases, target);
  }

  const link = join(root, `.current-${process.pid}`);
  symlinkSync(join("releases", name), link);
  try {
    renameSync(link, join(root, "current"));
  } finally {
    rmSync(link, { force: true });
  }
}

if (import.meta.main) {
  await install(process.env.OFFICE_SHELL_DIR || join(homedir(), ".local/share/office/shell"));
  console.log(`Selected shell release ${release}`);
}
