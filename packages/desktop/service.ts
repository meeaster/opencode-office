import { join } from "node:path";
import { Effect, FileSystem, Schema } from "effect";
import type { UserUnitOptions } from "@office/core/systemd/handles";
import { desktop } from "./handles.ts";

const health = Schema.decodeUnknownSync(Schema.Struct({ office: Schema.String, launcher: Schema.Int }));

const sources = Effect.fnUntraced(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const hash = new Bun.CryptoHasher("sha256");
  const pending = [""];

  while (pending.length) {
    const dir = pending.pop() ?? "";

    for (const name of (yield* fs.readDirectory(join(root, dir))).toSorted()) {
      if (name.startsWith(".") || ["node_modules", "target", "test", "gui"].includes(name)) {
        continue;
      }
      const file = join(dir, name);
      const path = join(root, file);
      const info = yield* fs.lstat(path);

      if (info.type === "Directory") {
        pending.push(file);
      } else if (info.type === "File" && /\.(?:[cm]?[jt]sx?|json)$/.test(file)) {
        hash.update(file).update("\0").update(yield* fs.readFile(path)).update("\0");
      }
    }
  }
  return hash.digest("hex");
});

export function unit(port: number): UserUnitOptions {
  return {
    id: "api",
    restartWhenChanged: ["serve.sh", "server.ts", "events.ts", "office.ts", "handles.ts"],
    render: (facts, entries) => Effect.gen(function* () {
      const versions = [];

      for (const { owner, folder, settings } of entries(desktop.apis)) {
        const hash = new Bun.CryptoHasher("sha256").update(yield* sources(folder)).update(JSON.stringify(settings));

        versions.push(`${owner} ${hash.digest("hex")}`);
      }
      return `[Unit]
Description=Office Desktop API on loopback port ${port}
# APIs: ${versions.toSorted().join(", ")}

[Service]
Type=exec
${facts.launch("serve.sh")}
Environment=${JSON.stringify(`DESKTOP_LAUNCHER=${facts.office.launcher}`).replaceAll("%", "%%")}
UMask=0077
SuccessExitStatus=143
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
`;
    }),
    ready: async ({ facts, pid }) => {
      try {
        const response = await fetch(`http://127.0.0.1:${port}/health`, { redirect: "error", signal: AbortSignal.timeout(1000) });
        const identity = health(await response.json());

        return response.ok && identity.office === facts.office.name && identity.launcher === pid;
      } catch {
        return false;
      }
    },
  };
}
