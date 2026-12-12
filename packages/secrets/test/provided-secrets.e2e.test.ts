// Provided secrets on the compiled executable: a package's declaration and the office's own entries,
// office check's warnings, office secrets set from standard input and at a hidden prompt on a
// pseudo-terminal, get and remove, and a value that appears nowhere but encrypted in its owner's file.
import { expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, lstatSync } from "node:fs";
import { dirname, join } from "node:path";

import { applyOfficeTools } from "../../../test/support/test-package.ts";
import { standardProgram, typedProject } from "../../../test/support/typed-project.ts";
import { recipient, sopsConfig } from "./sops.fixture.ts";

setDefaultTimeout(60_000);

// Every value given here holds the marker, which nothing else does.
const marker = "zq7v" + "kp3m";
const sentinel = `dpk_${marker}-never-printed`;

/** Every file under `folder` whose bytes hold `text`. */
function holding(folder: string, text: string): Array<string> {
  return readdirSync(folder, { recursive: true, encoding: "utf8" }).map(name => join(folder, name)).filter(path => {
    const info = lstatSync(path, { throwIfNoEntry: false });

    return info?.isFile() === true && readFileSync(path).includes(text);
  });
}

const options = JSON.stringify({ secrets: { entries: [{ name: "ROUTER_PASSWORD", label: "Router admin password" }] } });

/** An office selecting design (whose direct route declares DOOP_AGENT_KEY) and an office entry, whose applied SOPS and age are the host's. */
async function provided(f: Awaited<ReturnType<typeof typedProject>>) {
  const identity = join(f.env.XDG_CONFIG_HOME, "sops/age/keys.txt");
  Object.assign(f.env, { EXECUTOR_PORT: "1" });
  const trace = join(f.home, "trace.jsonl");

  /** Runs office with `args`, `stdin` on its standard input, and checks its status. */
  const office = async (status: number, args: Array<string>, stdin?: string) => {
    const child = Bun.spawn([f.exe, "--office", f.dir, ...args], { cwd: f.dir, env: { ...f.env, OFFICE_TRACE: trace }, stdin: stdin === undefined ? "ignore" : new TextEncoder().encode(stdin), stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, code] = await Promise.all([child.stdout.text(), child.stderr.text(), child.exited]);

    expect(code, stdout + stderr).toBe(status);
    expect(stdout + stderr).not.toContain(marker);

    return { stdout, stderr, both: stdout + stderr };
  };

  f.write("office.ts", standardProgram('import { Design } from "@office/core/design";', "yield* Design({ port: 41499 });", options));
  f.cli(0, "sync", "--packages");
  const tools: { tools: string } = JSON.parse(readFileSync(join(f.dir, ".office/runtime/tools.json"), "utf8"));

  await applyOfficeTools(dirname(tools.tools), [], { real: true });
  sopsConfig(f.dir, recipient(identity));

  return { identity, trace, office };
}

test("a declared secret warns until office secrets set stores it from standard input; get, remove and check follow it, and its value is nowhere else", async () => {
  using f = await typedProject();
  const { identity, trace, office } = await provided(f);

  // The fixture's office isn't up, so check fails elsewhere: only the secrets package's problems matter here.
  const problems = async () => (await office(1, ["check"])).both.split("\n").filter(line => /^(WARN|FAIL) package secrets:/.test(line));

  expect(await problems()).toEqual([
    "WARN package secrets: package design's secret DOOP_AGENT_KEY is not provided; run: office secrets set design DOOP_AGENT_KEY",
    "WARN package secrets: the office's secret ROUTER_PASSWORD is not provided; run: office secrets set office ROUTER_PASSWORD",
  ]);

  expect((await office(1, ["secrets", "set", "design", "DOOP_OTHER"], `${sentinel}\n`)).stderr).toContain("no installed package design declares DOOP_OTHER");
  expect((await office(1, ["secrets", "set", "design", "DOOP_AGENT_KEY"], `${marker}-without-prefix\n`)).stderr).toContain("that isn't a Doop agent key: it doesn't match ^dpk_; nothing was stored");
  expect((await office(1, ["secrets", "set", "design", "DOOP_AGENT_KEY"])).stderr).toContain("no Doop agent key given");
  expect(existsSync(join(f.dir, "secrets/provided"))).toBe(false);

  const stored = await office(0, ["secrets", "set", "design", "DOOP_AGENT_KEY"], `${sentinel}\n`);

  expect(stored.stderr).toContain("Doop agent key (design DOOP_AGENT_KEY)\nIn Doop, Settings → Agent keys");
  expect(stored.stdout).toBe("stored design DOOP_AGENT_KEY in secrets/provided/design.enc.json\n");
  // A flat SOPS file the office's identity decrypts.
  const decrypted = Bun.spawnSync(["sops", "decrypt", "--output-type", "json", "secrets/provided/design.enc.json"], { cwd: f.dir, env: { ...f.env, SOPS_AGE_KEY_FILE: identity } });

  expect(JSON.parse(decrypted.stdout.toString())).toEqual({ DOOP_AGENT_KEY: sentinel });

  const child = Bun.spawn([f.exe, "--office", f.dir, "secrets", "get", "design", "DOOP_AGENT_KEY"], { cwd: f.dir, env: f.env, stdout: "pipe", stderr: "pipe" });

  expect([await child.stdout.text(), await child.exited]).toEqual([sentinel, 0]);

  await office(0, ["secrets", "set", "office", "ROUTER_PASSWORD"], `${marker}-router\n`);
  expect(await problems()).toEqual([]);
  expect((await office(0, ["secrets", "remove", "office", "ROUTER_PASSWORD"])).stdout).toBe("removed office ROUTER_PASSWORD from secrets/provided/office.enc.json, which held nothing else and is deleted\n");
  expect((await office(1, ["secrets", "get", "office", "ROUTER_PASSWORD"])).stderr).toContain("office: ROUTER_PASSWORD is not provided; run: office secrets set office ROUTER_PASSWORD");

  // Design leaves office.ts: its store stays behind, and check names each value to remove.
  f.write("office.ts", standardProgram("", "", options));
  f.cli(0, "sync", "--packages");
  expect(await problems()).toEqual([
    "WARN package secrets: the office's secret ROUTER_PASSWORD is not provided; run: office secrets set office ROUTER_PASSWORD",
    "WARN package secrets: package design's secret DOOP_AGENT_KEY is stored but nothing declares it; run: office secrets remove design DOOP_AGENT_KEY",
  ]);
  await office(0, ["secrets", "remove", "design", "DOOP_AGENT_KEY"]);
  expect(readdirSync(join(f.dir, "secrets/provided"))).toEqual([]);

  // Only the encrypted files ever held them, and they hold them encrypted.
  expect(holding(f.root, marker)).toEqual([]);
  expect(readFileSync(trace, "utf8")).toContain("package.secrets.");
});

/**
 * `office secrets set <owner> <name>` on a pseudo-terminal (util-linux script), then `stty -a` in the
 * same terminal: `keys` is typed once the prompt `<label>: ` shows. The transcript, everything the
 * terminal showed.
 */
async function onTerminal(f: Awaited<ReturnType<typeof typedProject>>, owner: string, name: string, label: string, keys: string): Promise<string> {
  // The shell around office survives a Ctrl-C (a trap, unlike an ignored signal, isn't inherited) to report.
  const line = `trap : INT; ${f.exe} --office ${f.dir} secrets set ${owner} ${name}; echo "status=$?"; /bin/stty -a`;
  const child = Bun.spawn(["/usr/bin/script", "-qfec", line, "/dev/null"], { cwd: f.dir, env: { ...f.env, SHELL: "/bin/sh" }, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  const decoder = new TextDecoder();
  let transcript = "";
  let typed = false;

  for await (const chunk of child.stdout) {
    transcript += decoder.decode(chunk, { stream: true });

    if (!typed && transcript.includes(`${label}: `)) {
      typed = true;
      await child.stdin.write(keys);
      await child.stdin.flush();
    }
  }

  await child.stdin.end();
  await child.exited;

  return transcript;
}

const echoOn = (transcript: string) => /(^|[\s;])echo([\s;]|$)/m.test(transcript.slice(transcript.indexOf("status=")));

test("at a hidden prompt on a terminal: the label and guide show, what is typed never does, echo is back on after storing, Ctrl-C, an empty value or one that fails the pattern", async () => {
  using f = await typedProject();
  await provided(f);

  const stored = await onTerminal(f, "office", "ROUTER_PASSWORD", "Router admin password", `${marker}-typed\r`);

  expect(stored).toContain("Router admin password (office ROUTER_PASSWORD)");
  expect(stored).toContain("stored office ROUTER_PASSWORD in secrets/provided/office.enc.json");
  expect(stored).toContain("status=0");
  expect(stored).not.toContain(marker);
  expect(echoOn(stored)).toBe(true);
  const read = Bun.spawnSync([f.exe, "--office", f.dir, "secrets", "get", "office", "ROUTER_PASSWORD"], { cwd: f.dir, env: f.env });

  expect(read.stdout.toString()).toBe(`${marker}-typed`);

  const interrupted = await onTerminal(f, "design", "DOOP_AGENT_KEY", "Doop agent key", `dpk_${marker}-half\u0003`);

  expect(interrupted).toContain("In Doop, Settings → Agent keys");
  expect(interrupted).toContain("status=130");
  expect(interrupted).not.toContain(marker);
  expect(echoOn(interrupted)).toBe(true);

  const empty = await onTerminal(f, "design", "DOOP_AGENT_KEY", "Doop agent key", "\r");

  expect(empty).toContain("no Doop agent key given");
  expect(empty).toContain("status=1");
  expect(echoOn(empty)).toBe(true);

  const wrong = await onTerminal(f, "design", "DOOP_AGENT_KEY", "Doop agent key", `${marker}-wrong\r`);

  expect(wrong).toContain("that isn't a Doop agent key: it doesn't match ^dpk_; nothing was stored");
  expect(wrong).toContain("status=1");
  expect(wrong).not.toContain(marker);
  expect(echoOn(wrong)).toBe(true);
  expect(existsSync(join(f.dir, "secrets/provided/design.enc.json"))).toBe(false);
});
