import crypto from 'node:crypto';
import fs from 'node:fs/promises';

/**
 * Generate a fresh 256-bit token, persist it (mode 0600, never overwriting an
 * existing file) and return it. The caller needs the value itself: later it
 * is also used as an HMAC key for command-approval tokens.
 */
export async function issueToken(tokenPath: string): Promise<string> {
  const token = crypto.randomBytes(32).toString('hex');
  await fs.writeFile(tokenPath, token, { mode: 0o600, flag: 'wx' });
  return token;
}

/** Constant-time check of an `Authorization: Bearer <token>` header. */
export function bearerMatches(header: string | undefined, token: string): boolean {
  const prefix = 'Bearer ';
  if (header === undefined || !header.startsWith(prefix)) return false;
  const given = crypto.createHash('sha256').update(header.slice(prefix.length)).digest();
  const want = crypto.createHash('sha256').update(token).digest();
  return crypto.timingSafeEqual(given, want);
}

/**
 * Only the literal bound address and port are accepted. `localhost` is
 * rejected on purpose: after DNS rebinding a browser presents an
 * attacker-controlled name while actually reaching loopback.
 */
export function isAllowedHost(host: string | undefined, port: number): boolean {
  return host === `127.0.0.1:${port}`;
}
