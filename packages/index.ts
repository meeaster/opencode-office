import { Office as SelectionOffice } from "../sdk/selection.ts";
import { Standard } from "./standard.ts";
import { AgentDesktop } from "@office/core/agent-desktop";
import { ArtifactShare } from "@office/core/artifact-share";
import { Atlassian } from "@office/core/atlassian";
import { AwsEmulator } from "@office/core/aws-emulator";
import { Baku } from "@office/core/baku";
import { Browser } from "@office/core/browser";
import { ChatGPTApps } from "@office/core/chatgpt-apps";
import { Claude } from "@office/core/claude";
import { Codex } from "@office/core/codex";
import { CommitHooks } from "@office/core/commit-hooks";
import { Cron } from "@office/core/cron";
import { Datadog } from "@office/core/datadog";
import { Design } from "@office/core/design";
import { Desktop } from "@office/core/desktop";
import { Executor } from "@office/core/executor";
import { Fanout } from "@office/core/fanout";
import { GitHub } from "@office/core/github";
import { Hex } from "@office/core/hex";
import { Knowledge } from "@office/core/knowledge";
import { MiseIntegration } from "@office/core/mise-integration";
import { Workspace } from "@office/core/office";
import { OpenCode } from "@office/core/opencode";
import { References } from "@office/core/references";
import { Repos } from "@office/core/repos";
import { Scratch } from "@office/core/scratch";
import { SecretScanning } from "@office/core/secret-scanning";
import { Secrets } from "@office/core/secrets";
import { Seeds } from "@office/core/seeds";
import { Shell } from "@office/core/shell";
import { Skills } from "@office/core/skills";
import { Systemd } from "@office/core/systemd";
import { Tools } from "@office/core/tools";
import { TypeScriptLint } from "@office/core/typescript-lint";
import { Warming } from "@office/core/warming";
import { Workflows } from "@office/core/workflows";
import { Worktrees } from "@office/core/worktrees";

export { Selection, declarePackage, loadSelection, matchesDeclaration, replayDeclaration, withSlot } from "../sdk/selection.ts";
export type { Call, OfficeIdentity, PackageMetadata, SelectedOffice, SelectedPackage } from "../sdk/selection.ts";

export const Office = {
  ...SelectionOffice,
  Standard,
  AgentDesktop,
  ArtifactShare,
  Atlassian,
  AwsEmulator,
  Baku,
  Browser,
  ChatGPTApps,
  Claude,
  Codex,
  CommitHooks,
  Cron,
  Datadog,
  Design,
  Desktop,
  Executor,
  Fanout,
  GitHub,
  Hex,
  Knowledge,
  MiseIntegration,
  Workspace,
  OpenCode,
  References,
  Repos,
  Scratch,
  SecretScanning,
  Secrets,
  Seeds,
  Shell,
  Skills,
  Systemd,
  Tools,
  TypeScriptLint,
  Warming,
  Workflows,
  Worktrees,
} as const;
