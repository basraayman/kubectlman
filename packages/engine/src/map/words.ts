/** What everything on a map says in the same way. */

import { isRecord, recordIn, recordsIn } from '../json.js';

/** `a, b and c`, and for a long list `a, b, c, d, e, f and 12 more`. */
export function names(list: readonly string[], max = 6): string {
  const all = list.length > max + 1 ? [...list.slice(0, max), `${String(list.length - max)} more`] : list;
  return all.length < 2 ? all.join('') : `${all.slice(0, -1).join(', ')} and ${all.at(-1)!}`;
}

/** What a selector asks for: `app=web and tier in (front, back)`. */
export function asks(selector: unknown): string {
  const { matchLabels, matchExpressions } = recordIn(selector);
  return names([
    ...Object.entries(recordIn(matchLabels)).map(([key, value]) => `${key}=${String(value)}`),
    ...recordsIn(matchExpressions).map(({ key, operator, values }) => (operator === 'Exists' ? String(key) : operator === 'DoesNotExist' ? `no ${String(key)}`
      : `${String(key)} ${operator === 'NotIn' ? 'not in' : 'in'} (${(Array.isArray(values) ? values : []).join(', ')})`)),
  ]);
}
export const asksNothing = (selector: unknown): boolean => isRecord(selector) && asks(selector) === '';

const MACROS: Record<string, string> = { '@hourly': '0 * * * *', '@daily': '0 0 * * *', '@midnight': '0 0 * * *', '@weekly': '0 0 * * 0', '@monthly': '0 0 1 * *' };
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const isNumber = (field: string): boolean => /^\d+$/.test(field);

function when(minute: string, hour: string, day: string, weekday: string): string | undefined {
  const always = day === '*' && weekday === '*';
  const step = (field: string): string | undefined => /^\*\/(\d+)$/.exec(field)?.[1];
  const every = (n: string, what: string): string => (n === '1' ? `every ${what}` : `every ${n} ${what}s`);
  if (always && hour === '*') {
    if (minute === '*' || step(minute) !== undefined) return every(step(minute) ?? '1', 'minute');
    return minute === '0' ? 'every hour' : isNumber(minute) ? `every hour, at ${minute} past` : undefined;
  }
  if (always && minute === '0' && step(hour) !== undefined) return every(step(hour)!, 'hour');
  if (!isNumber(minute) || !isNumber(hour)) return undefined;
  const at = `at ${String(Number(hour))}:${minute.padStart(2, '0')}`;
  if (always) return `every day ${at}`;
  if (day === '*' && /^(1-5|MON-FRI)$/i.test(weekday)) return `on weekdays ${at}`;
  if (day === '*' && /^[0-7]$/.test(weekday)) return `every ${DAYS[Number(weekday) % 7]!} ${at}`;
  return weekday === '*' && isNumber(day) ? `on day ${day} of the month ${at}` : undefined;
}

/** When a CronJob starts. A schedule that takes more than a few words stays as it is written. */
export function whenOf(schedule: string, zone = ''): string {
  const [minute = '', hour = '', day = '', month = '', weekday = '', ...more] = (MACROS[schedule] ?? schedule).trim().split(/\s+/);
  const words = month === '*' && more.length === 0 ? when(minute, hour, day, weekday) : undefined;
  return `${words ?? `on ${schedule || 'no schedule yet'}`}${zone === '' ? '' : `, ${zone}`}`;
}

/** What to call several of a kind: `Ingresses`. */
export const severalOf = (kind: string): string => (/s$/.test(kind) ? `${kind}es` : /[^aeiou]y$/.test(kind) ? `${kind.slice(0, -1)}ies` : `${kind}s`);
