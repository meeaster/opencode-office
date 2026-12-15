import { Schema } from "effect";

export const WorkspaceMembers = Schema.Array(Schema.String.check(Schema.isPattern(/^(?:packages\/\*|test\/[a-z0-9][a-z0-9-]*)$/)));
export const auxiliaryMembers = (members: ReadonlyArray<string>) => members.filter(path => path.startsWith("test/"));
