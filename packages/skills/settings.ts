// The skills package's settings: its sources and the IDs it enables. Office decodes office.yaml's
// entry with `settingsSchema` before any of this package's code runs.
import { Effect, Predicate, Schema, SchemaGetter, SchemaParser } from "effect";

/** A skill ID: lowercase letters and digits, joined by single dashes, as agent runtimes name skills. */
export const skillId = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

const relativePath = /^(?!\/)(?!(?:.*\/)?\.\.(?:\/|$))[^\\]+$/;

/** A branch, or a tag pattern such as `v2.*`, that `office skills update` follows. */
const track = /^(?!\/)(?!.*\/$)(?!(?:.*\/)?\.\.(?:\/|$))[A-Za-z0-9._/*+-]+$/;

const SkillId = Schema.String.check(Schema.isPattern(skillId));

const RelativePath = Schema.String.check(Schema.isPattern(relativePath));

const FolderSource = Schema.Struct({
  folder: RelativePath.annotate({ description: "An office folder whose child folders holding a SKILL.md are skills, by folder name" }),
});

const GitSkill = Schema.Struct({ name: SkillId, path: RelativePath });

const GitSource = Schema.Struct({
  repo: Schema.String.check(Schema.isMinLength(1)).annotate({ description: "The repository's URL, as git clones it" }),
  ref: Schema.String.check(Schema.isPattern(/^[0-9a-f]{40}$/)).annotate({ description: "The full commit SHA sync uses; office skills update and office refresh move it along track" }),
  track: Schema.optionalKey(Schema.String.check(Schema.isPattern(track)).annotate({ description: "A branch, or a tag pattern such as v2.*, of which the highest stable version wins" })),
  skills: Schema.Array(GitSkill).check(Schema.isMinLength(1)),
});

export type GitSource = typeof GitSource.Type;

export type Source = GitSource | typeof FolderSource.Type;

// A source with a repo is decoded as a Git source and any other as a folder, so a wrong one reads
// only its own kind's problems, not every member's of a union.
const Source = Schema.Unknown.pipe(Schema.decodeTo(Schema.Union([FolderSource, GitSource]), {
  decode: SchemaGetter.transformEffect((input, options) => SchemaParser.decodeUnknownEffect(Predicate.hasProperty(input, "repo") ? GitSource : FolderSource)(input, options)),
  encode: SchemaGetter.transform(source => source),
}));

const Sources = Schema.Array(Source).annotate({
  description: "Where standalone skills come from, besides the folders packages offer: { folder } offers each skill folder directly inside an office folder; { repo, ref, track, skills } offers named folders of a Git repository at the full commit ref, which office skills update moves along track.",
});

const Enabled = Schema.Array(SkillId).check(Schema.isUnique()).annotate({ description: "The IDs of the skills linked into the office root's .agents/skills/" });

export const settingsSchema = Schema.Struct({
  sources: Sources.pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
  enabled: Enabled.pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
});

export type SkillSettings = typeof settingsSchema.Type;

export function isGit(source: Source): source is GitSource {
  return "repo" in source;
}
