import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { standardProgram, typedProject } from "../support/typed-project.ts";
import { declaration } from "./package-command.fixture.ts";
import { toolPath } from "../../src/tool.ts";

const checkout = toolPath(".");

// Prints every way package code can reach descriptor 1 while it is imported and set up, counts its
// setups, and once a handler has run (the probe's handler emits probe-handled), with NOISY_LATE prints
// again, and with NOISY_FAIL throws.
const noisy = declaration("noisy", `{
  setup: () => Effect.tryPromise({ try: async () => {
    appendFileSync(process.env.PROBE + ".setups", "setup\\n");
    console.log("setup log");
    process.stdout.write("setup write\\n");
    writeSync(1, "setup fd\\n");
    const helper = Bun.spawn(["/bin/sh", "-c", 'printf "%s\\\\n" "helper stdout"'], { stdout: "inherit", stderr: "inherit" });
    if (await helper.exited !== 0) throw Error("helper failed");
    // On the next turn of the event loop, once the handler has returned.
    if (process.env.NOISY_LATE) process.once("probe-handled", () => setTimeout(() => {
      console.log("late log");
      process.stdout.write("late write\\n");
      Bun.spawn(["/bin/sh", "-c", "echo late helper"], { stdout: "inherit", stderr: "inherit" });
    }));
    if (process.env.NOISY_FAIL) process.once("probe-handled", () => setTimeout(() => { throw Error("late failure"); }));
  }, catch: error => new PackageError({ message: error.message }) }),
}`, 'import { appendFileSync, writeSync } from "node:fs";\nconsole.log("module log");');

const probe = declaration("probe", `{
  commands: {
    "probe text": {
      summary: "Returns text",
      usage: "<kind>",
      result: ({ args, office }) => Effect.tryPromise({ try: async () => {
        await Promise.resolve();
        console.log("handler log");
        process.emit("probe-handled");
        if (args[0] === "fail") throw Error("result failed");
        if (args[0] === "number") return 7;
        if (args[0] === "status") process.exitCode = 23;
        if (args[0] === "bun-options") return spawnSync("/bin/sh", ["-c", 'printf "%s\\\\n" "\${BUN_OPTIONS-unset}" "\${OFFICE_CALLER_BUN_OPTIONS-unset}"']).stdout.toString();
        if (args[0] === "hold-result") {
          const holder = Bun.spawn(["/bin/sh", "-c", 'for i in $(/usr/bin/seq 500); do [ -f "$RESULT_GATE" ] && exit; /bin/sleep .02; done'], { stdio: ["ignore", "ignore", "ignore", "ignore", 4] });
          holder.unref();
          writeFileSync(join(office.dir, "reader-pid"), String(process.pid));
          return "buffered result";
        }
        return { lines: "one\\ntwo", terminated: "one\\ntwo\\n", empty: "", exact: { exact: "one\\ntwo" }, large, status: large }[args[0]];
      }, catch: error => new PackageError({ message: error.message }) }),
    },
    "probe act": {
      summary: "Runs a script",
      run: () => Effect.promise(async () => {
        console.log("handler tty " + (process.stdout.isTTY === true));
        process.stdout.write("handler write\\n");
        const script = Bun.spawn(["/bin/sh", "-c", 'echo "script stdout"; echo "script stderr" >&2; [ -t 1 ] && echo "script tty"; while [ ! -f "$GATE" ]; do sleep 0.02; done; exit 23'], { stdio: ["inherit", "inherit", "inherit"] });
        process.exitCode = await script.exited;
      }),
    },
  },
}`, 'import { spawnSync } from "node:child_process";\nimport { writeFileSync } from "node:fs";\nimport { join } from "node:path";\nconst large = "x".repeat(1 << 20);');

export const noise = "module log\nsetup log\nsetup write\nsetup fd\nhelper stdout\n";

export async function office(report?: string, options = "") {
  const f = await typedProject();
  const { root, exe } = f;
  const counter = join(root, "probe");
  Object.assign(f.env, { PROBE: counter });
  const gate = join(f.home, "gate");
  const bun = join(f.home, "bun");

  // The checkout's bin/office starts with `env bun`: only Bun is added to PATH.
  mkdirSync(bun);
  symlinkSync(process.execPath, join(bun, "bun"));
  f.write("packages/local/noisy/index.ts", noisy);
  f.write("packages/local/probe/index.ts", probe);
  if (report) {
    f.write("packages/local/report/index.ts", report);
    f.write("packages/local/report/scripts/job.sh", "true\n");
  }
  f.write("office.ts", standardProgram(`
    import Noisy from "./packages/local/noisy/index.ts";
    import Probe from "./packages/local/probe/index.ts";
    ${report ? 'import Report from "./packages/local/report/index.ts";' : ""}
  `, `yield* Noisy(); yield* Probe(); ${report ? "yield* Report();" : ""}`, options));
  writeFileSync(`${counter}.setups`, "");
  writeFileSync(gate, "");

  const launchers = { compiled: [exe], source: [join(checkout, "bin/office")] };
  const env = (extra: Record<string, string> = {}) => ({ ...f.env, PATH: `${bun}:${f.env.PATH}`, GATE: gate, ...extra });
  const setups = () => readFileSync(`${counter}.setups`, "utf8").split("\n").length - 1;

  /** Runs office with standard output and standard error as separate pipes. */
  const streams = (launcher: keyof typeof launchers, args: Array<string>, extra: Record<string, string> = {}) => {
    const result = Bun.spawnSync([...launchers[launcher], "--office", f.dir, ...args], { cwd: root, env: env(extra) });

    return { status: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
  };

  /**
   * Runs office in a pseudo-terminal, with one of its streams sent to a file instead, or neither
   * (`file` "none", the file then empty); returns both.
   */
  const terminal = async (launcher: keyof typeof launchers, args: Array<string>, file: "stdout" | "stderr" | "none") => {
    const path = join(f.home, `${file}.txt`);
    const run = { stdout: '"$@" >"$FILE"', stderr: '"$@" 2>"$FILE"', none: ': >"$FILE"; "$@"' }[file];
    let screen = "";

    const shell = Bun.spawn(["/bin/sh", "-c", `${run}; status=$?; printf '<end>'; exit $status`, "sh", ...launchers[launcher], "--office", f.dir, ...args], {
      cwd: root, env: env({ FILE: path }), terminal: { cols: 200, rows: 24, data: (_, data) => { screen += new TextDecoder().decode(data); } },
    });

    const status = await shell.exited;

    for (let i = 0; i < 200 && !screen.endsWith("<end>"); i++) {
      await Bun.sleep(10);
    }
    shell.terminal?.close();

    return { status, screen: screen.replace(/<end>$/, "").replaceAll("\r\n", "\n"), file: readFileSync(path, "utf8") };
  };

  /**
   * Runs office with standard output and standard error opened on one file separately, standard
   * error appending: each writes at its own offset, so what went through which shows.
   */
  const separate = (launcher: keyof typeof launchers, args: Array<string>) => {
    const path = join(f.home, "separate.txt");
    const result = Bun.spawnSync(["/bin/sh", "-c", '"$@" >"$FILE" 2>>"$FILE"', "sh", ...launchers[launcher], "--office", f.dir, ...args], { cwd: root, env: env({ FILE: path }) });

    return { status: result.exitCode, file: readFileSync(path, "utf8") };
  };

  return { ...f, gate, launchers, env, setups, streams, terminal, separate };
}
