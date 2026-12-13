// The session's first turn as OpenCode stored it: the original submitted user message (skill text,
// typed text, then attachments, in OpenCode's order) and the user-role additions OpenCode made around
// it. Role alone never decides authorship; attachments show metadata only.
import { Schema } from "effect";
import { fingerprint } from "./report.ts";
import type { Attribution, Contribution, Kind } from "./report.ts";

const Attachment = Schema.Struct({ mime: Schema.String, name: Schema.optionalKey(Schema.String), source: Schema.optionalKey(Schema.Struct({ type: Schema.String })), bytes: Schema.optionalKey(Schema.Number) });

const SkillAttachment = Schema.Struct({ id: Schema.String, name: Schema.String, text: Schema.optionalKey(Schema.String) });

/** The stored message fields the first turn reads; attachment bytes are never decoded. */
export const StoredMessage = Schema.Struct({
  id: Schema.String,
  type: Schema.String,
  text: Schema.optionalKey(Schema.String),
  description: Schema.optionalKey(Schema.String),
  name: Schema.optionalKey(Schema.String),
  skill: Schema.optionalKey(Schema.String),
  skills: Schema.optionalKey(Schema.Array(SkillAttachment)),
  files: Schema.optionalKey(Schema.Array(Attachment)),
  metadata: Schema.optionalKey(Schema.Struct({ background: Schema.optionalKey(Schema.Boolean) })),
});

export type StoredMessage = typeof StoredMessage.Type;

export type RawPart = { readonly messageID?: string; readonly tokens: number };

export type FirstTurn = {
  /** `partial`: the turn continues past the stored messages read; later additions are not shown. */
  readonly state: "available" | "partial" | "unavailable" | "empty";
  readonly reason?: string;
  readonly contributions: ReadonlyArray<Contribution>;
  readonly texts: ReadonlyMap<string, string>;
};

const userRole = new Set(["user", "synthetic", "skill", "location-switched", "shell"]);

type Piece = Attribution & { kind: Kind; name: string; chars: number; text?: string; skill?: string };

const unattributed: Attribution = { owner: "unknown", scope: "unknown", confidence: "unknown", evidence: "added by OpenCode; the message doesn't record which component" };

const you: Attribution = { owner: "you", scope: "user", confidence: "confirmed", evidence: "the submitted message" };

function pieces(message: StoredMessage, skillOwner: (id: string) => Attribution): Array<Piece> {
  switch (message.type) {
    case "user":
      return [
        ...(message.skills ?? []).flatMap(skill => (skill.text === undefined ? [] : [{ ...skillOwner(skill.id), kind: "skill attachment" as const, name: skill.name, chars: skill.text.length, text: skill.text, skill: skill.id }])),
        ...(message.text === undefined || message.text === "" ? [] : [{ ...you, kind: "submitted text" as const, name: "your message", chars: message.text.length, text: message.text }]),
        ...(message.files ?? []).map(file => ({ ...you, evidence: "attached to the submitted message", kind: "attachment" as const, name: `${file.name ?? "unnamed"} (${file.mime})`, chars: file.bytes ?? 0 })),
      ];
    case "skill":
      return [{ ...skillOwner(message.skill ?? message.name ?? ""), kind: "loaded skill", name: message.name ?? message.skill ?? "skill", chars: message.text?.length ?? 0, text: message.text, skill: message.skill ?? message.name ?? "" }];
    case "synthetic":
      return [{ ...unattributed, kind: "synthetic addition", name: message.description ?? "synthetic message", chars: message.text?.length ?? 0, text: message.text }];
    case "shell":
      return message.metadata?.background === true ? [] : [{ ...unattributed, evidence: "a shell command the user ran, added by OpenCode", kind: "synthetic addition", name: "shell command", chars: 0 }];
    case "location-switched":
      return [{ ...unattributed, evidence: "a location change, added by OpenCode", kind: "synthetic addition", name: "location change", chars: 0 }];
    default:
      return [];
  }
}

/**
 * The first turn from the stored messages, oldest first: what reached the model as user input
 * before the first reply. A compaction before the first submitted message means the original is
 * gone: that is reported, never replaced by a later message. `unread` is how many messages were read when
 * more remain, so a turn or user message beyond them is reported as not read, not as missing.
 */
export function firstTurn(messages: ReadonlyArray<StoredMessage>, unread: number | undefined, raw: ReadonlyArray<RawPart>, skillOwner: (id: string) => Attribution, advertisement: (skill: string) => string | undefined): FirstTurn {
  const user = messages.findIndex(message => message.type === "user");
  const compaction = messages.findIndex(message => message.type === "compaction");

  if (messages.length === 0) {
    return { state: "empty", reason: "the session has no stored messages", contributions: [], texts: new Map() };
  }

  if (user === -1 && unread !== undefined) {
    return { state: "unavailable", reason: `no submitted user message in the first ${unread} stored messages read`, contributions: [], texts: new Map() };
  }

  if (user === -1 || (compaction !== -1 && compaction < user)) {
    return { state: "unavailable", reason: user === -1 ? "no submitted user message is stored" : "the original first turn is not in stored history: it starts with a compaction", contributions: [], texts: new Map() };
  }
  const reply = messages.findIndex((message, index) => index > user && (message.type === "assistant" || message.type === "compaction"));
  const turn = messages.slice(0, reply === -1 ? undefined : reply).filter(message => userRole.has(message.type));
  const contributions: Array<Contribution> = [];
  const texts = new Map<string, string>();

  for (const message of turn) {
    const parts = pieces(message, skillOwner);
    const measured = raw.filter(part => part.messageID === message.id);

    parts.forEach((piece, index) => {
      const id = `f.${message.id}.${index}-${fingerprint(message.id, piece.kind, piece.name, piece.chars, piece.text ?? "")}`;
      const linked = piece.skill === undefined ? undefined : advertisement(piece.skill);
      const { text, skill: _, ...attribution } = piece;

      contributions.push({
        ...attribution,
        id,
        section: "first-turn",
        order: contributions.length,
        parent: `message ${message.id} part ${index}`,
        source: `message/${message.type}`,
        origin: "stored",
        estimatedTokens: measured.length === parts.length ? measured[index].tokens : undefined,
        text: text === undefined ? "unavailable" : text === "" ? "empty" : "available",
        related: linked === undefined ? [] : [linked],
      });

      if (text !== undefined) {
        texts.set(id, text);
      }
    });
  }

  return reply === -1 && unread !== undefined
    ? { state: "partial", reason: `the first turn continues past the first ${unread} stored messages read; later additions are not shown`, contributions, texts }
    : { state: "available", contributions, texts };
}