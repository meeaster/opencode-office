import type { RegistryRef } from "../sdk/index.ts";

/** Whether `row` belongs to `registry`: gathering validated each entry's value against the registry its id names. */
export function isClaim<Value, Row extends { id: string; value: unknown }>(row: Row, registry: RegistryRef<Value>): row is Row & { value: Value } {
  return row.id === registry.id;
}
