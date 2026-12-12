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

export type Approval = "ask" | "allow";
/** The section every workflow ends with as the plugin registers it: a journal entry and proposed changes after each run. */
export function afterTheRun(dir: string) {
  return [
    "",
    "## After the run",
    "",
    "Before your final reply, compare what this run did with the workflow above: where you departed",
    "from it, what it didn't cover, what you had to work out or ask the user, and what went wrong.",
    `Read \`${join(dir, "journal.md")}\` (earlier runs are there; create it when missing) and append`,
    "an entry, even when nothing departed:",
    "",
    "```markdown",
    "## <YYYY-MM-DD> · <session ID> · <done | stopped | failed>",
    "- Departed: <what, or nothing>",
    "- Proposed: <a change, or nothing> (open)",
    "```",
    "",
    "Then give the user at most three changes that would change what a later run does, written as",
    "the `write-workflow` skill asks: general guidance, preferably a Gotchas line rather than new",
    "steps, and nothing for a one-off or for what a capable agent would do anyway. Say when an",
    "earlier run proposed the same change. Don't edit the workflow: the user decides.",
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

  type OptionalFields = { description?: string; unknownApproval?: string };
  const optional: OptionalFields = {};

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