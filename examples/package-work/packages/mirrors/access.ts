// What office setup reads before cloning anything: each mirror with a URL, read-write when the
// office pushes to it. Settings here are office.yaml's as written, not yet checked, so a mirror is
// read only when its name and url are strings; `push: true` asks for read-write.
import { Result, Schema } from "effect";
import { Package } from "@office/sdk";
import type { AccessSource } from "@office/sdk";

const Remote = Schema.Struct({ name: Schema.String, url: Schema.String, push: Schema.optionalKey(Schema.Unknown) });

const decodeList = Schema.decodeUnknownResult(Schema.Array(Schema.Unknown));
const decodeRemote = Schema.decodeUnknownResult(Remote);

export default Package.access(settings => {
  const mirrors = Result.getOrElse(decodeList(settings.mirrors), () => []);

  return mirrors.flatMap(mirror => Result.match(decodeRemote(mirror), {
    onFailure: () => [],
    onSuccess: ({ name, url, push }): Array<AccessSource> => [{ name, url, access: push === true ? "read-write" : "read" }],
  }));
});
