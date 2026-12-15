import { describe, expect, it } from 'vitest';
import { parseSha256, sha256Hex, Sha256Verifier } from '../src/verify.js';

const blob = Buffer.from('hello kubectl');

describe('Sha256Verifier', () => {
  it('accepts a matching digest (case-insensitive)', async () => {
    const d = sha256Hex(blob);
    await expect(new Sha256Verifier().verify(blob, { sha256: d.toUpperCase() })).resolves.toEqual({
      digest: 'ok', signature: 'unavailable',
    });
  });
  it('rejects a blob whose sha256 does not match', async () => {
    await expect(new Sha256Verifier().verify(Buffer.from('other'), { sha256: sha256Hex(blob) }))
      .rejects.toThrow(/digest mismatch/);
  });
  it('reports signature "unavailable" when no sig or cert is supplied', async () => {
    const r = await new Sha256Verifier().verify(blob, { sha256: sha256Hex(blob) });
    expect(r.signature).toBe('unavailable');
  });
  it('does not claim a signature is ok just because one was supplied', async () => {
    const r = await new Sha256Verifier().verify(blob, {
      sha256: sha256Hex(blob), sig: Buffer.from('x'), cert: Buffer.from('y'),
    });
    expect(r.signature).toBe('unavailable');
  });
});

describe('parseSha256', () => {
  it('takes the digest and ignores a trailing filename', () => {
    const d = 'a'.repeat(64);
    expect(parseSha256(`${d}  kubectl\n`)).toBe(d);
  });
  it.each(['', 'zz', 'a'.repeat(63), '<html>'])('rejects %j', (t) => {
    expect(() => parseSha256(t)).toThrow(/64-character/);
  });
});
