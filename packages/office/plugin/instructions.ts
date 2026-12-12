// The office's guidance for a session, from the last application. The office
// package's plugin adds it to each session; `office instructions [folder]` runs this same code to print it, so the
// text is never hidden. Every folder of the office gets the same text: a session started inside a
// working repository also loads that repository's own instructions, natively. Its reads are Node's,
// inside named Effects that need no services: OpenCode gives the plugin none.
import { Effect, Option, Result } from "effect";
import { officeRootAt, readSynced } from "@office/core/sdk/applied-settings";
import sessionScope from "../session-scope.txt" with { type: "text" };

type OfficeInfo = Effect.Success<ReturnType<typeof readSynced>>;

/**
 * What every session is told about package downloads while the office's Socket Firewall is on. It
 * holds wherever the office's environment is loaded: the managed OpenCode service, and a shell that
 * sources the environment file (`office setup` prints the line).
 */
function firewallLines(office: OfficeInfo): Array<string> {
  if (!office.socketFirewall) {
    return [];
  }

  const ages = /^0+[mhdw]$/.test(office.minimumReleaseAge) ? "Package managers take new releases as soon as they're published." : `Package managers take only releases at least ${office.minimumReleaseAge} old (\`minimumReleaseAge\` in \`pnpm-workspace.yaml\`), so a just-published version isn't found yet.`;

  return [
    "- Package downloads go through Socket Firewall (`sfw`) wherever the office's environment is loaded (the managed OpenCode service, or a shell that sources `~/.local/share/office/env.sh`): `npm`, `npx`, `pnpm`, `pip`, `pip3`, `uv`, `uvx` and `cargo` are wrappers that run `sfw <command>`, and `mise install`, `use` and `upgrade` run behind it. A refused package fails the command with `=== Socket Firewall ===` and `blocked <ecosystem> package: name: …; reason: malware`: tell the user, and never route around the wrappers (a real binary by its path, another registry). " + ages + " A script that runs a mise-managed tool many times runs faster under `mise exec -- <script>`, which keeps the wrappers first.",
  ];
}

function officeText(office: OfficeInfo): string {
  return [
    `# The ${office.name} office`,
    "",
    "This session is in an office: a source-controlled folder of work. Paths below are relative to the office root.",
    "",
    "- Working repositories, when the office has them, are checkouts under `repos/`; read-only references are under `references/`; throwaway work goes in `scratch/`. The office's own repository keeps all three out of its commits.",
    sessionScope.trimEnd(),
    "- `office.ts` selects packages from installed collections and local workspaces in `packages/<name>/`. Edit sources, never the managed copies in `.office/packages/`. The `references` package's settings declare the references; with the `repos` package, its settings declare the working repositories; with the `skills` package, its settings choose the standalone skills linked into the root's `.agents/skills/`. After changing it, run `office sync`. A package's desktop app panel gets installed on the app's machine when `office sync` runs.",
    "- For onboarding use `office setup`. Owner credentials are human-only: let the human run `office executor credentials` in their terminal, never capture its output in an agent transcript. Keep private age identities and decrypted runtime state outside the office repository.",
    "- Scheduled jobs are the `cron` package's: the office's own go under `Cron({ jobs })` in `office.ts`, changes to packages' jobs under `overrides`; `office cron list` shows which jobs apply in this office, and `office up` applies a schedule change.",
    "- `git` in `office.ts` sets the commit identity of the office's jobs; with `credentials: 'gh'`, HTTPS remotes use the user's GitHub login, which the user manages on the host. Never run `gh auth login`, `logout` or `switch` for them.",
    ...(office.phase === "incomplete" || office.fullSync === "failed" ? ["- The last sync is incomplete. Run `office sync` to finish applying it."] : []),
    ...firewallLines(office),
  ].join("\n");
}

/** What a session started in `folder` is told about its office, or "" outside an office. */
export const officeInstructions = Effect.fn("office.officeInstructions")(function* (folder: string) {
  const dir = yield* officeRootAt(folder);

  if (Option.isNone(dir)) {
    return "";
  }

  const read = yield* Effect.result(readSynced(dir.value));

  return Result.isSuccess(read) ? officeText(read.success) : "# Office guidance unavailable\n\nThe applied record is missing or invalid. Run `office sync`.";
});
