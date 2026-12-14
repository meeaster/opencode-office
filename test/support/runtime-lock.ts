import { runtimeBinding } from "../../src/runtime-policy.ts";
import type { Office } from "../../src/office.ts";
import { defaultPins, writeLock } from "../../src/versions.ts";
import type { Pin } from "../../src/versions.ts";
import { run } from "./effect.ts";

export function writeRuntimeLock(office: Office, mise: Pin = defaultPins.mise) {
  return run(writeLock(office.dir, {
    executor: { ...defaultPins.executor, policy: runtimeBinding(office, "executor") },
    mise: { ...mise, policy: runtimeBinding(office, "mise") },
    sfw: { ...defaultPins.sfw, policy: runtimeBinding(office, "sfw") },
  }));
}
