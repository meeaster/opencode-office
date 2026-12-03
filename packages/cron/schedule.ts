// The schedule grammar: five UTC cron fields as effect's Cron reads them, or a macro such as @daily,
// read into the systemd calendar a timer uses.
import { Cron, Result } from "effect";

const macros = new Map(Object.entries({
  "@yearly": "0 0 1 1 *",
  "@annually": "0 0 1 1 *",
  "@monthly": "0 0 1 * *",
  "@weekly": "0 0 * * 0",
  "@daily": "0 0 * * *",
  "@midnight": "0 0 * * *",
  "@hourly": "0 * * * *",
}));

/** The characters a schedule may hold, on one line, so it can't add a line to generated input. */
export const scheduleCharacters = String.raw`^[\w@?*,/ \t-]+$`;

/**
 * A five-field expression or a macro read in UTC, or undefined when it isn't a schedule. Cron also
 * takes a leading seconds field, which a schedule doesn't offer.
 */
export function parseSchedule(expression: string): Cron.Cron | undefined {
  const fields = macros.get(expression) ?? expression;

  if (!new RegExp(scheduleCharacters).test(expression) || fields.trim().split(/\s+/).length !== 5) {
    return undefined;
  }

  return Result.getOrUndefined(Cron.parse(fields, "UTC"));
}

function values(set: ReadonlySet<number>, format: (value: number) => string = String): string {
  return set.size === 0 ? "*" : [...set].sort((a, b) => a - b).map(format).join(",");
}

const weekdays = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

const twoDigits = (number: number) => String(number).padStart(2, "0");

/** The systemd OnCalendar value for the same minutes, in UTC. Cron leaves an unrestricted field empty. */
export function calendar({ minutes, hours, days, months, weekdays: weekday }: Cron.Cron): string {
  const date = `*-${values(months, twoDigits)}-${values(days, twoDigits)}`;
  const time = `${values(hours, twoDigits)}:${values(minutes, twoDigits)}:00`;

  return `${weekday.size === 0 ? "" : `${values(weekday, (index: number) => weekdays[index])} `}${date} ${time} UTC`;
}
