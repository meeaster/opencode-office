export function declaration(id: string, body: string, prelude = "", requires: Array<string> = []) {
  return `import { Effect, Schema } from "effect";
import { Package, PackageError } from "@office/core/sdk";
${prelude}
export default Package.declare(import.meta.url, ${JSON.stringify({ id, description: id, requires })}, Package.define(${body}));
`;
}
