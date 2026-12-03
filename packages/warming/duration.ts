/** How long before the cache expires a ping goes out. */
export const margin = 30_000;

const pattern = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/;

/** Milliseconds in a duration such as `4m30s`, `30m` or `1h`, or undefined for text that isn't a positive one. */
export function parseDuration(text: string): number | undefined {
  const match = pattern.exec(text);

  if (!match || text === "") {
    return undefined;
  }
  const [hours, minutes, seconds] = match.slice(1).map(part => Number(part ?? 0));
  const millis = ((hours * 60 + minutes) * 60 + seconds) * 1000;

  return millis > 0 ? millis : undefined;
}
