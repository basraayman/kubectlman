/** What came in as JSON, before anybody knows what it is. */

export const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

export const isString = (v: unknown): v is string => typeof v === 'string';

/** For reading on: what is not there, or is something else, has nothing in it. */
export const recordIn = (v: unknown): Record<string, unknown> => (isRecord(v) ? v : {});
export const recordsIn = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? v.filter(isRecord) : []);
/** What is at the end of a path, or undefined when it stops before that. */
export const at = (v: unknown, ...path: string[]): unknown => path.reduce((o, key) => recordIn(o)[key], v);
/** The text there, and '' when there is none. */
export const textAt = (v: unknown, ...path: string[]): string => { const found = at(v, ...path); return isString(found) ? found : ''; };
