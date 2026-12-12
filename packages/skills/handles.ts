import { posix } from "node:path";
import { Schema, SchemaGetter } from "effect";
import { Registry } from "@office/core/sdk";
import { skillId } from "./settings.ts";

/** A package skill directory or the office-relative parent of skill folders. */
export type SkillFolder = { readonly directory: string; readonly folder?: never } | { readonly folder: string; readonly directory?: never };

const directoryPath = /^[a-zA-Z0-9_-][\w.-]*(?:\/[a-zA-Z0-9_-][\w.-]*)*$/;
const normalizedFolder = /^(?:\.|(?!\.{1,2}(?:\/|$))[^/\\\0\r\n]+(?:\/(?!\.{1,2}(?:\/|$))[^/\\\0\r\n]+)*)$/;

/** A folder as offered, normalized when it is a plain relative path; anything else is left for the check to name. */
function normalize(folder: string): string {
  if (folder === "" || posix.isAbsolute(folder) || folder.split("/").includes("..") || /[\\\0\r\n]/.test(folder)) {
    return folder;
  }

  return posix.normalize(folder).replace(/\/$/, "");
}

const Folder = Schema.String.pipe(Schema.decodeTo(Schema.String.check(Schema.isPattern(normalizedFolder)), {
  decode: SchemaGetter.transform(normalize),
  encode: SchemaGetter.transform(folder => folder),
}));

const Offer = Schema.Struct({
  directory: Schema.optionalKey(Schema.String.check(Schema.isPattern(directoryPath), Schema.isPattern(new RegExp(`(?:^|/)${skillId.source.slice(1)}`)))),
  folder: Schema.optionalKey(Folder),
}).pipe(Schema.refine((offer): offer is SkillFolder => (offer.directory === undefined) !== (offer.folder === undefined), { message: "directory or folder: give exactly one" }));

/** Offers a package skill or the skill folders directly inside an office-relative folder. */
export const skills = Registry.define({ id: "skills", schema: Offer });
