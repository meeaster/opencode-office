import { posix } from "node:path";
import { Registry } from "@office/sdk";
import type { AddContext } from "@office/sdk/legacy";
import { skillId } from "./settings.ts";

/** A package skill directory or the office-relative parent of skill folders. */
export type SkillFolder = { directory: string; folder?: never } | { folder: string; directory?: never };

const directoryPath = /^[a-zA-Z0-9_-][\w.-]*(?:\/[a-zA-Z0-9_-][\w.-]*)*$/;
const normalizedFolder = /^(?:\.|(?!\.{1,2}(?:\/|$))[^/\\\0\r\n]+(?:\/(?!\.{1,2}(?:\/|$))[^/\\\0\r\n]+)*)$/;

const registry = Registry.legacy<SkillFolder>({
  id: "skills",
  schema: {
    type: "object",
    additionalProperties: false,
    properties: {
      directory: {
        type: "string",
        pattern: directoryPath.source,
        allOf: [{ pattern: `(?:^|/)${skillId.source.slice(1)}` }],
      },
      folder: { type: "string", pattern: normalizedFolder.source },
    },
  },
  check({ directory, folder }) {
    if ((directory === undefined) === (folder === undefined)) throw new Error("directory or folder: give exactly one");
  },
});

/** Offers a package skill or the skill folders directly inside an office-relative folder. */
export const skills = {
  ...registry,
  add(ctx: AddContext, offer: SkillFolder): void {
    const { folder } = offer;

    if (typeof folder === "string" && folder !== "" && !posix.isAbsolute(folder) && !folder.split("/").includes("..") && !/[\\\0\r\n]/.test(folder)) {
      registry.add(ctx, { ...offer, folder: posix.normalize(folder).replace(/\/$/, "") });
    } else {
      registry.add(ctx, offer);
    }
  },
};
