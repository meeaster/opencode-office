// The office's guidance for a session, from the last application. The office
// package's plugin adds it to each session; `office instructions [folder]` runs this same code to print it, so the
// text is never hidden. Every folder of the office gets the same text, naming the office's absolute
// root so other packages' office-relative paths still resolve from a repository or worktree: a
// session started inside a working repository also loads that repository's own instructions, natively. Its reads are Node's,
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

  const ages = /^0+[mhdw]$/.test(office.minimumReleaseAge) ? "Releases are eligible as soon as they're published." : `Releases must be at least ${office.minimumReleaseAge} old (\`minimumReleaseAge\` in \`pnpm-workspace.yaml\`).`;

  return [
    "- Socket Firewall (`sfw`) screens package managers and mise installs in the office environment. Report blocked downloads. Never bypass the wrappers, including via direct binaries, alternate registries or caches. " + ages + " For repeated tool calls, `mise exec -- <script>` keeps wrappers first.",
  ];
}

function officeText(root: string, office: OfficeInfo): string {
  return [
    `# The ${office.name} office`,
    "",
    `Office root: \`${root}\`. Unless otherwise stated, relative paths in office-provided context start there. Resolve them against this root even from repos and worktrees.`,
    "",
    sessionScope.trimEnd(),
    "Move with `tools.opencode.session.move({ directory: \"<absolute target path>\" })`, omitting `sessionID`. Wait until the next tool call for work there.",
    "",
    "- Edit package sources (`packages/<name>/` for local packages), never `.office/packages/`. Run `office sync` after changing `office.ts`.",
    "- For onboarding, use `office setup`. Only the owner may reveal or save credentials in their own terminal. Never capture that output. Keep private age identities and decrypted state outside the repo.",
    "- Configure jobs through `cron` in `office.ts`. Inspect with `office cron list`; apply changes with `office sync` then `office up`.",
    "- `git` in `office.ts` sets job identity. The owner manages GitHub login. Never run `gh auth login`, `logout` or `switch` for them.",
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

  return Result.isSuccess(read) ? officeText(dir.value, read.success) : "# Office guidance unavailable\n\nThe applied record is missing or invalid. Run `office sync`.";
});
