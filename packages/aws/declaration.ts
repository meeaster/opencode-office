import { Package } from "@office/core/sdk";
import definition from "./office.ts";

export const Aws = Package.declare(import.meta.url, {
  id: "aws",
  description: "The AWS CLI as a shared tool, with AWS SAM CLI, AWS CDK and a local AWS emulator, Floci (https://github.com/floci-io/floci), as options: the emulator runs with its web console in the office's compose project, and sessions get the floci skill.",
  requires: ["opencode", "references", "tools"],
  access: "./access.ts",
}, definition);
