// Build a local, offline image for isolated feature builds from Nix store paths.
// Usage: bun image.ts TAG STORE_PATH... The closure is copied, never linked.
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  existsSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

const [tag, ...paths] = Bun.argv.slice(2);
if (!tag || !paths.length || paths.some((p) => !/^\/nix\/store\/[\w.+-]+$/.test(p))) {
  throw Error("Usage: image.ts TAG /nix/store/PATH...");
}
function capture(...cmd: Array<string>) {
  const result = Bun.spawnSync(cmd, { stdin: "ignore", stderr: "inherit" });
  if (result.exitCode !== 0) {
    throw Error(`${cmd[0]} failed`);
  }
  return result.stdout.toString().trim();
}
const closure = capture("nix-store", "-qR", ...paths).split("\n");
function find(file: string, among = closure) {
  const root = among.find((p) => existsSync(join(p, file)));
  return root && join(root, file);
}
// The builder is an ordinary user, so a private umask here would lock it out of every command.
process.umask(0o022);
const stage = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "evals-image-"));
try {
  for (const dir of ["usr/bin", "etc/ssl/certs", "lib64", "tmp", "root"]) {
    mkdirSync(join(stage, dir), { recursive: true });
  }
  chmodSync(stage, 0o755);
  chmodSync(join(stage, "tmp"), 0o1777);
  symlinkSync("usr/bin", join(stage, "bin"));
  const linked = new Set<string>();
  for (const path of paths) {
    for (const name of existsSync(join(path, "bin")) ? readdirSync(join(path, "bin")) : []) {
      if (!linked.has(name)) {
        linked.add(name);
        symlinkSync(join(path, "bin", name), join(stage, "usr/bin", name));
      }
    }
  }
  for (const name of ["sh", "env", "sleep", "tar", "git", "bun", "opencode"]) {
    if (!linked.has(name)) {
      throw Error(`No store path provides bin/${name}`);
    }
  }
  const certificates = find("etc/ssl/certs/ca-bundle.crt");
  const loader = find("lib/ld-linux-x86-64.so.2");
  const cxx = find("lib/libstdc++.so.6");
  if (!certificates || !loader || !cxx) {
    throw Error("The closure needs CA certificates, glibc and libstdc++");
  }
  symlinkSync(certificates, join(stage, "etc/ssl/certs/ca-certificates.crt"));
  symlinkSync(loader, join(stage, "lib64/ld-linux-x86-64.so.2"));
  writeFileSync(
    join(stage, "etc/passwd"),
    "root:x:0:0:root:/root:/bin/sh\nbuilder:x:1000:1000:builder:/home/builder:/bin/sh\n",
  );
  writeFileSync(join(stage, "etc/group"), "root:x:0:\nbuilder:x:1000:\n");
  const env = [
    "PATH=/usr/bin",
    "LANG=C.UTF-8",
    "SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt",
    `LD_LIBRARY_PATH=${cxx.slice(0, cxx.lastIndexOf("/"))}`,
    ...(linked.has("claude") ? ["OPENCODE_CLAUDE_PATH=/usr/bin/claude"] : []),
  ];
  const tar = Bun.spawn(
    [
      "tar",
      "--sort=name",
      "--numeric-owner",
      "--owner=0",
      "--group=0",
      "--mtime=@1",
      "--hard-dereference",
      "-cf",
      "-",
      "-C",
      stage,
      ".",
      "-C",
      "/",
      ...closure.map((p) => p.slice(1)),
    ],
    { stdin: "ignore", stderr: "inherit" },
  );
  const load = Bun.spawn(
    ["docker", "import", ...env.flatMap((e) => ["--change", `ENV ${e}`]), "-", tag],
    { stdin: tar.stdout, stderr: "inherit" },
  );
  const [id, loaded, packed] = await Promise.all([
    new Response(load.stdout).text(),
    load.exited,
    tar.exited,
  ]);
  if (loaded !== 0 || packed !== 0) {
    throw Error("Image import failed");
  }
  process.stdout.write(id.trim() + "\n");
} finally {
  rmSync(stage, { recursive: true, force: true });
}
