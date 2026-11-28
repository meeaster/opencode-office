import { posix } from "node:path";
import { Registry, type RegistryEntry, type SetupContext } from "@office/sdk";
import { skillId } from "./settings.ts";

/** A skill folder a package offers: a path inside the package, whose last part is the skill's ID. */
export type SkillFolder = { directory: string } | { folder: string };

type OfferOptions = { directory: string; folder?: never } | { folder: string; directory?: never };

const portable = /^[a-zA-Z0-9_-][\w.-]*(?:\/[a-zA-Z0-9_-][\w.-]*)*$/;

function parse(input: RegistryEntry): SkillFolder {
  const unknown = Object.keys(input).filter(key => key !== "directory" && key !== "folder");

  if (unknown.length) throw new Error(`a skill offer: unknown key ${unknown.join(", ")}; it has either directory or folder`);

  if (("directory" in input) === ("folder" in input)) throw new Error("a skill offer must have either directory or folder");

  if ("folder" in input) {
    const { folder } = input;

    if (typeof folder !== "string" || folder === "" || posix.isAbsolute(folder) || folder.split("/").includes("..") || /[\\\0\r\n]/.test(folder)) throw new Error("a skill offer: folder must be a path relative to the office root, such as .office/data/my-package/skills");

    return { folder: posix.normalize(folder).replace(/\/$/, "") };
  }

  const { directory } = input;

  if (typeof directory !== "string" || !portable.test(directory)) throw new Error("a skill offer: directory must be a relative path inside the package, such as skills/review");

  if (!skillId.test(posix.basename(directory))) throw new Error(`a skill offer: ${directory} must end in a skill ID: lowercase letters and digits, joined by single dashes`);

  return { directory };
}

const offers = Registry.define<SkillFolder>({ id: "skills.offers", parse });

/** Offers a package skill or the skill folders directly inside an office-relative folder. */
export const skills = {
  ...offers,
  add(ctx: Pick<SetupContext, "add">, offer: OfferOptions): void {
    ctx.add(offers, offer);
  },
};
