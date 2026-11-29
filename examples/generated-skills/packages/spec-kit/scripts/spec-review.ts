import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { appliedSettingsPath } from "@office/sdk/applied-settings-legacy";

const { OFFICE_TOOL, OFFICE_ROOT, OFFICE_PACKAGE_DATA } = process.env;

if (!OFFICE_TOOL || !OFFICE_ROOT || !OFFICE_PACKAGE_DATA) throw new Error("run this script through office tools postinstall spec-kit");

const profile = execFileSync(OFFICE_TOOL, ["-c", '.packages["spec-kit"].profile', join(OFFICE_ROOT, appliedSettingsPath)], { encoding: "utf8" }).trim();
const folder = join(OFFICE_PACKAGE_DATA, "skills/spec-review");

mkdirSync(folder, { recursive: true });

writeFileSync(join(folder, "SKILL.md"), `---
name: spec-review
description: Review a change against its approved specification.
---

Review profile: ${profile}

Read the approved specification and the diff. Call out each requirement the diff
doesn't meet, with a file path and an example of the behavior that differs.
`);
