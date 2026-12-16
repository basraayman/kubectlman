import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

/**
 * Generate a fresh 256-bit token, persist it (mode 0600) and return it. Each
 * launch replaces any previous token. The caller needs the value itself:
 * later it is also used as an HMAC key for command-approval tokens.
 *
 * The old file is removed first (which also removes a pre-existing symlink,
 * so `wx` then creates an ordinary file). `wx` (O_CREAT|O_EXCL) additionally
 * refuses to follow a symlink planted in the window between the `rm` and the
 * open; that race is not deterministically testable.
 */
export async function issueToken(tokenPath: string): Promise<string> {
  const token = crypto.randomBytes(32).toString('hex');
  await fs.mkdir(path.dirname(tokenPath), { recursive: true, mode: 0o700 });
  await fs.rm(tokenPath, { force: true });
  await fs.writeFile(tokenPath, token, { mode: 0o600, flag: 'wx' });
  return token;
}

/**
 * Constant-time equality for a secret presented by a caller. Both sides are hashed first, so a
 * value of the wrong length compares in constant time instead of throwing, and no comparison in
 * this codebase leaks a prefix length through timing. Every secret check goes through here;
 * `===` on a secret is the kind of thing that is correct until someone moves it.
 */
export function secretMatches(given: string | undefined, want: string): boolean {
  if (typeof given !== 'string' || want === '') return false;
  const a = crypto.createHash('sha256').update(given).digest();
  const b = crypto.createHash('sha256').update(want).digest();
  return crypto.timingSafeEqual(a, b);
}

/** Constant-time check of an `Authorization: Bearer <token>` header. */
export function bearerMatches(header: string | undefined, token: string): boolean {
  const prefix = 'Bearer ';
  if (header === undefined || !header.startsWith(prefix)) return false;
  return secretMatches(header.slice(prefix.length), token);
}

/**
 * Only the literal bound address and port are accepted. `localhost` is
 * rejected on purpose: after DNS rebinding a browser presents an
 * attacker-controlled name while actually reaching loopback.
 */
export function isAllowedHost(host: string | undefined, port: number): boolean {
  return host === `127.0.0.1:${port}`;
}

/**
 * The one web origin allowed to talk to the service is the page the service
 * itself serves. A browser attaches `Origin` to every POST, a same-origin one
 * included, so refusing every Origin outright refuses the service's own page;
 * accepting the literal bound origin and nothing else keeps every other page
 * out. This is not the defence against DNS rebinding — `isAllowedHost` is, and
 * it still runs first; after rebinding the browser believes it is same-origin
 * and would send a matching Origin.
 *
 * An absent Origin (a non-browser client, or a same-origin GET) and the opaque
 * `null` (a sandboxed frame, a `file://` page) are accepted exactly as before.
 * Neither can do anything without the bearer, which only the launch URL carries.
 */
export function isAllowedOrigin(origin: string | undefined, port: number): boolean {
  if (origin === undefined || origin === 'null') return true;
  return origin === `http://127.0.0.1:${port}`;
}
