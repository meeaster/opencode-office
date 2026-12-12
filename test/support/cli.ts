import { toolPath } from "../../src/tool.ts";

/** The command that runs the CLI: the suite's compiled executable when it has one, else the checkout's sources. */
export const officeCommand = (): [string, ...Array<string>] => {
  const compiled = process.env.OFFICE_TEST_DISTRIBUTION;

  return compiled ? [compiled] : [process.execPath, "--no-install", "--no-env-file", "--config=/dev/null", toolPath("src/launcher/main.ts")];
};
