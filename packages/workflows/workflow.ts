// A workflow's SKILL.md as the plugin registers it and office check reads it.
import { Result, Schema } from "effect";

/** The office-relative folder the workflows are in. */
export const folder = "workflows";

/** The frontmatter key under `metadata` that says whether loading a workflow asks the owner. */
export const approvalKey = "office/approval";

export type Approval = "ask" | "allow";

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

  if (!header) return { id, name: id, approval: "ask", content: text };
  const content = text.slice(header[0].length);
  const decoded = Result.try({ try: () => Bun.YAML.parse(header[1]), catch: message }).pipe(Result.flatMap(yaml => decodeHeader(yaml).pipe(Result.mapError(message))));

  if (Result.isFailure(decoded)) return { id, name: id, approval: "ask", unreadable: decoded.failure, content };
  const { name, description, metadata } = decoded.success;
  const approval = metadata?.[approvalKey];

  return {
    id,
    name: name?.trim() || id,
    ...(description?.trim() ? { description: description.trim() } : {}),
    approval: approval === "allow" ? "allow" : "ask",
    ...(approval === undefined || approval === "ask" || approval === "allow" ? {} : { unknownApproval: String(approval) }),
    content,
  };
}