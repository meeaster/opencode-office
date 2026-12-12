import { Effect, Schema } from "effect";

/** A skill ID: lowercase letters and digits, joined by single dashes, as agent runtimes name skills. */
export const skillId = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

const relativePath = /^(?!\/)(?!(?:.*\/)?\.\.(?:\/|$))[^\\\0\r\n]+$/;

/** A branch, or a tag pattern such as `v2.*`, that `office skills update` follows. */
const track = /^(?!\/)(?!.*\/$)(?!(?:.*\/)?\.\.(?:\/|$))[A-Za-z0-9._/*+-]+$/;

const SkillId = Schema.String.check(Schema.isPattern(skillId));

const RelativePath = Schema.String.check(Schema.isPattern(relativePath));

const FolderSource = Schema.Struct({
  folder: RelativePath.annotate({ description: "An office folder whose child folders holding a SKILL.md are skills, by folder name" }),
});

const GitSkill = Schema.Struct({ name: SkillId, path: RelativePath });

const Repo = Schema.String.check(Schema.isMinLength(1), Schema.makeFilter(repo => !/^https?:\/\/[^/]*@/i.test(repo) || "Use Git credentials outside the repository URL"));
const Skills = Schema.Array(GitSkill).check(Schema.isMinLength(1));
const Commit = Schema.String.check(Schema.isPattern(/^[0-9a-f]{40}$/));
const Track = Schema.String.check(Schema.isPattern(track));

export const Pin = Schema.Struct({ repo: Repo, track: Track, commit: Commit });

const Fixed = Schema.Struct({ repo: Repo, ref: Commit, skills: Skills });
const Tracked = Schema.Struct({ id: SkillId, repo: Repo, track: Track, skills: Skills });

const Source = Schema.Union([FolderSource, Fixed, Tracked]);

export type GitSource = typeof Fixed.Type;
export type TrackedSource = typeof Tracked.Type;
export type ResolvedSettings = { sources: ReadonlyArray<GitSource | typeof FolderSource.Type>; enabled: ReadonlyArray<string> };

const Sources = Schema.Array(Source).check(Schema.makeFilter(sources => {
  const ids = new Set<string>();

  for (const source of sources) {
    if ("id" in source) {
      if (ids.has(source.id)) {
        return `duplicate tracked skill source ID ${source.id}`;
      }
      ids.add(source.id);
    }
  }

  return true;
})).annotate({ description: "Office folders, fixed Git commits, or Git tracks resolved by stable ID in skills.lock" });

const Enabled = Schema.Array(SkillId).check(Schema.isUnique()).annotate({ description: "The IDs of the skills linked into the office root's .agents/skills/" });

export const settingsSchema = Schema.Struct({
  sources: Sources.pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
  enabled: Enabled.pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
});

export type SkillSettings = typeof settingsSchema.Type;
