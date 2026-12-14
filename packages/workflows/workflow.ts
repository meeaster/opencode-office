// A workflow's SKILL.md as the plugin registers it and office check reads it.
import { join } from "node:path";
import { Result, Schema } from "effect";

/** The office-relative folder the workflows are in. */
export const folder = "workflows";

export const sharedFolder = "_shared";

export function skillLocation(name: string, shared: boolean) {
  const directory = shared ? join(sharedFolder, name) : name;

  return {
    shared,
    id: shared ? `workflow/${name}` : name,
    directory,
    file: join(directory, shared ? "SKILL.md" : "skill/SKILL.md"),
  };
}

/** The frontmatter key under `metadata` that says whether loading a workflow asks the owner. */
export const approvalKey = "office/approval";

/** The frontmatter key under `metadata` that names the model for a run in a subagent. */
export const modelKey = "office/model";

// OpenCode's model reference: provider/model with an optional #effort.
const modelFormat = /^[^/\s#]+\/[^\s#]+(#[^\s#]+)?$/;

export type Approval = "ask" | "allow";
export function afterTheRun(dir: string) {
  return [
    "",
    "## Run boundaries",
    "Before acting, check workflows/AGENTS.md if present. After delayed approval, verify the target and inputs again.",
    "A new user prompt ends this segment. To resume, reload the workflow with skill, check prior results and live state,",
    "then continue from the first unfinished step. If an effect is uncertain, stop and reconcile it before retrying.",
    "Compaction or returning from a native permission prompt in this turn does not require a reload.",
    "",
    "## After the run",
    `Before replying, record one concise line in \`${join(dir, "journal.md")}\` (create if missing):`,
    "`YYYY-MM-DD · <run ID(s)> · done | stopped | failed · <verified outcome or next step>`.",
    `List \`${join(dir, "runs")}/<timestamp>_<runId>.json\`; match sessionId and startedAt. Read only those fields and runId. On resume update the original line, keeping all segment IDs.`,
    "Only add bullets for meaningful departures or recurring fixes. Before proposing a fix, search the journal for previous decisions.",
    "Mark new proposals (open); suggest up to three to the owner. Leave the procedure unchanged.",
    "",
  ].join("\n");
}

export type Workflow = {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly approval: Approval;
  /** The approval as written, when it is neither `ask` nor `allow`; the workflow asks. */
  readonly unknownApproval?: string;
  /** The model for a run in a subagent, as `provider/model` or `provider/model#effort`. */
  readonly model?: string;
  /** The model as written, when it isn't a model reference; a subagent run uses the session's model. */
  readonly unknownModel?: string;
  /** Why the frontmatter couldn't be read, when it couldn't; the workflow has no name or description of its own. */
  readonly unreadable?: string;
  /** The body after the frontmatter. */
  readonly content: string;
};

const frontMatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;

const Header = Schema.Struct({
  name: Schema.optionalKey(Schema.String),
  description: Schema.optionalKey(Schema.String),
  metadata: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
});

const decodeHeader = Schema.decodeUnknownResult(Header);

const message = (error: unknown) => error instanceof Error ? error.message : String(error);

// Bun's parser, as the knowledge and typescript-lint plugins use for their skills' frontmatter.
export function parseWorkflow(id: string, text: string): Workflow {
  const header = frontMatter.exec(text);

  if (!header) {
    return { id, name: id, approval: "ask", content: text };
  }
  const content = text.slice(header[0].length);
  const decoded = Result.try({ try: () => Bun.YAML.parse(header[1]), catch: message }).pipe(Result.flatMap(yaml => decodeHeader(yaml).pipe(Result.mapError(message))));

  if (Result.isFailure(decoded)) {
    return { id, name: id, approval: "ask", unreadable: decoded.failure, content };
  }
  const { name, description, metadata } = decoded.success;
  const approval = metadata?.[approvalKey];

  const model = metadata?.[modelKey];

  type OptionalFields = { description?: string; unknownApproval?: string; model?: string; unknownModel?: string };
  const optional: OptionalFields = {};

  if (typeof model === "string" && modelFormat.test(model.trim())) {
    optional.model = model.trim();
  } else if (model !== undefined) {
    optional.unknownModel = String(model);
  }

  if (description?.trim()) { optional.description = description.trim(); }
  if (approval !== undefined && approval !== "ask" && approval !== "allow") { optional.unknownApproval = String(approval); }

  return {
    ...optional,
    id,
    name: name?.trim() || id,
    approval: approval === "allow" ? "allow" : "ask",
    content,
  };
}