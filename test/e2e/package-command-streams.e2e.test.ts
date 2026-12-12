import { expect, setDefaultTimeout, test } from "bun:test";
import { join } from "node:path";
import { noise, office } from "./package-command-output.fixture.ts";

setDefaultTimeout(30_000);

for (const launcher of ["compiled", "source"] as const) {
  test(`${launcher}: a run handler streams its script's output before it exits, with the script's status`, async () => {
    using f = await office();
    const count = f.setups();

    expect(f.streams(launcher, ["probe", "act"], { TMPDIR: join(f.home, "missing") })).toEqual({ status: 23, stdout: "handler tty false\nhandler write\nscript stdout\n", stderr: `${noise}script stderr\n` });
    expect(f.setups()).toBe(count + 1);

    const waiting = join(f.home, "waiting");
    const child = Bun.spawn([...f.launchers[launcher], "--office", f.dir, "probe", "act"], { cwd: f.root, env: f.env({ GATE: waiting }), stdout: "pipe", stderr: "pipe" });
    const reader = child.stdout.getReader();
    const deadline = Date.now() + 15_000;
    let seen = "";

    try {
      while (!seen.includes("script stdout\n") && Date.now() < deadline) {
        const { value, done } = await Promise.race([reader.read(), Bun.sleep(deadline - Date.now()).then(() => ({ value: undefined, done: true }))]);

        if (done) {
          break;
        }
        seen += new TextDecoder().decode(value);
      }

      expect({ seen, exited: child.exitCode }).toEqual({ seen: "handler tty false\nhandler write\nscript stdout\n", exited: null });
      await Bun.write(waiting, "");
      expect(await child.exited).toBe(23);
    } finally {
      // Whatever failed above, the script stops waiting and office doesn't outlive the test.
      await Bun.write(waiting, "");
      child.kill();
    }
  });

  test(`${launcher}: in a terminal, standard output and standard error stay apart`, async () => {
    using f = await office();

    // Standard output is the terminal and standard error a file.
    expect(await f.terminal(launcher, ["probe", "text", "lines"], "stderr")).toEqual({ status: 0, screen: "one\ntwo\n", file: `${noise}handler log\n` });
    expect(await f.terminal(launcher, ["probe", "act"], "stderr")).toEqual({ status: 23, screen: "handler tty true\nhandler write\nscript stdout\nscript tty\n", file: `${noise}script stderr\n` });

    // Standard error is the terminal and standard output a file.
    expect(await f.terminal(launcher, ["probe", "text", "lines"], "stdout")).toEqual({ status: 0, screen: `${noise}handler log\n`, file: "one\ntwo\n" });
    expect(await f.terminal(launcher, ["probe", "act"], "stdout")).toEqual({ status: 23, screen: `${noise}script stderr\n`, file: "handler tty false\nhandler write\nscript stdout\n" });

    // Both are the terminal.
    expect(await f.terminal(launcher, ["probe", "text", "lines"], "none")).toEqual({ status: 0, screen: `${noise}handler log\none\ntwo\n`, file: "" });
    expect(await f.terminal(launcher, ["probe", "act"], "none")).toEqual({ status: 23, screen: `${noise}handler tty true\nhandler write\nscript stdout\nscript stderr\nscript tty\n`, file: "" });
  });

  test(`${launcher}: standard output and standard error opened on one file separately stay apart`, async () => {
    using f = await office();
    const diagnostics = `${noise}handler log\n`;

    // Standard error appended the diagnostics at its own offset; the result then went to standard output's, the file's start.
    expect(f.separate(launcher, ["probe", "text", "lines"])).toEqual({ status: 0, file: `one\ntwo\n${diagnostics.slice("one\ntwo\n".length)}` });
  });
}
