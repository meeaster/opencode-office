// Session guidance for the applied office.
import { Effect, Option, Result } from "effect";
import { officeRootAt, readSynced } from "@office/core/sdk/applied-settings";
import sessionScope from "../session-scope.txt" with { type: "text" };

type OfficeInfo = Effect.Success<ReturnType<typeof readSynced>>;

function firewallLines(office: OfficeInfo): Array<string> {
  if (!office.socketFirewall) {
    return [];
  }

  const ages = /^0+[mhdw]$/.test(office.minimumReleaseAge) ? "Releases are eligible as soon as they're published." : `Releases must be at least ${office.minimumReleaseAge} old.`;

  return [
    "- Socket Firewall (`sfw`) screens package managers in the office environment. Report blocked downloads. Never bypass the wrappers, including via direct binaries, alternate registries or caches. " + ages,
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
    "- Edit the configuration flake and its imported modules. Build the Home Manager profile before switching. Use `office update --check` to preview routine updates; `office update` applies them.",
    "- Only the owner may reveal or save credentials in their terminal. Keep private keys and decrypted state out of Git and the Nix store.",
    "- Configure `office.jobs` and `office.cron.git` in Nix. Inspect systemd timers with `systemctl --user list-timers` and services with `office compose status`.",
    "- The owner manages GitHub login. Never run `gh auth login`, `logout` or `switch` for them.",
    ...(office.phase === "incomplete" || office.fullSync === "failed" ? ["- The last sync is incomplete. Inspect `office status` and `office check` before proceeding."] : []),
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

  return Result.isSuccess(read) ? officeText(dir.value, read.success) : "# Office guidance unavailable\n\nThe applied record is missing or invalid. Check the selected Home Manager generation and `office status`.";
});
