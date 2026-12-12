import { homedir } from "node:os";
import { join } from "node:path";

const url = "https://anoma.ly/release/baku/cli/stable/install";
const response = await fetch(url);
if (!response.ok) {
  throw new Error(`${url} answered ${response.status}`);
}
const script = await response.text();
if (!script.startsWith("#!/bin/sh")) {
  throw new Error(`${url} didn't return the Baku installer`);
}

const install = Bun.spawn(["sh", "-s"], {
  stdin: new Blob([script]),
  stdout: "inherit",
  stderr: "inherit",
  env: {
    ...process.env,
    BAKU_CHANNEL: "stable",
    BAKU_INSTALL: join(homedir(), ".local/bin"),
    BAKU_PREFIX: join(process.env.XDG_DATA_HOME || join(homedir(), ".local/share"), "baku"),
  },
});
process.exitCode = await install.exited;
