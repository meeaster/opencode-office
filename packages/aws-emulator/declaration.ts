import { Package } from "@office/core/sdk";
import definition from "./office.ts";

export const AwsEmulator = Package.declare(import.meta.url, {
  id: "aws-emulator",
  description: "A local AWS emulator, Floci (https://github.com/floci-io/floci), with its web console, in the office's compose project, for testing against AWS APIs without a real account; agents use it through the AWS CLI the package installs and the floci skill.",
  requires: ["opencode", "references", "tools"],
  access: "./access.ts",
}, definition);
