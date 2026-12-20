// A detached process group keeps the CLI's terminal signals out of OpenCode.
// Its leader stays alive to kill the whole group even if the job takes SIGKILL.
const [owner, command, ...args] = process.argv.slice(2);
function checkOwner() {
  if (process.ppid !== Number(owner)) {
    process.kill(-process.pid, "SIGKILL");
  }
}
checkOwner();
const watch = setInterval(checkOwner, 200);
process.on("SIGINT", () => {});
process.on("SIGTERM", () => {});
try {
  const child = Bun.spawn([command, ...args], {
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  });
  process.exitCode = await child.exited;
} finally {
  clearInterval(watch);
}
export {};
