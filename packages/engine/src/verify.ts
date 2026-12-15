import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';

export type VerifyResult = { digest: 'ok'; signature: 'ok' | 'unavailable' | 'failed' };

/** Signature state as it was known at install time. Never widened by anything later. */
export type SignatureState = VerifyResult['signature'];

export interface Verifier {
  /** Throws when the digest does not match. Signature problems are reported in the result. */
  verify(blob: Buffer, a: { sha256: string; sig?: Buffer; cert?: Buffer }): Promise<VerifyResult>;
}

export const sha256Hex = (data: Buffer): string => createHash('sha256').update(data).digest('hex');

/**
 * Hex SHA-256 of a file, read as a stream. A kubectl binary is ~60 MB, and discovery hashes one
 * per cached version at startup, so this never holds the whole file in memory the way
 * `sha256Hex(await readFile(p))` does.
 */
export async function sha256File(file: string): Promise<string> {
  const hash = createHash('sha256');
  await pipeline(createReadStream(file), hash);
  return hash.digest('hex');
}

/** Parse the first token of a published `.sha256` file; it may carry a filename. */
export function parseSha256(text: string): string {
  const token = text.trim().split(/\s+/)[0]?.toLowerCase() ?? '';
  if (!/^[0-9a-f]{64}$/.test(token)) throw new Error('published sha256 is not a 64-character hex digest');
  return token;
}

/**
 * Checks the blob against the published SHA-256 only. Signature verification is
 * not performed, so the signature state is always 'unavailable': this is honest,
 * not a pass. The published digest comes from the same origin as the blob, so
 * this catches corruption and truncation but not a compromised origin.
 */
export class Sha256Verifier implements Verifier {
  async verify(blob: Buffer, a: { sha256: string; sig?: Buffer; cert?: Buffer }): Promise<VerifyResult> {
    if (sha256Hex(blob) !== a.sha256.toLowerCase()) {
      throw new Error('digest mismatch: downloaded blob does not match the published sha256');
    }
    return { digest: 'ok', signature: 'unavailable' };
  }
}
