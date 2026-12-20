type Fixture = { cwd: string; env: Record<string, string | undefined> };

export function fixtureCommand(args: Array<string>, options: Fixture) {
  if (!args.includes("--budget") || args.includes("--dry-run") || args.includes("--plan")) {
    return args;
  }
  const preview = Bun.spawnSync([...args, "--dry-run"], { cwd: options.cwd, env: options.env });
  const id = /Plan ID: ([a-f0-9]{64})/.exec(preview.stderr.toString())?.[1];
  if (!id) {
    throw Error(preview.stderr.toString());
  }
  return [...args, "--plan", id];
}

export function fixtureCli(args: Array<string>, options: Fixture) {
  return Bun.spawnSync(fixtureCommand(args, options), options);
}

export function startFixture(args: Array<string>, options: Fixture & { stderr: "pipe" }) {
  return Bun.spawn(fixtureCommand(args, options), options);
}
