import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { toMessageSignatureBundle } from '@sigstore/bundle';
import { toSignedEntity, toTrustMaterial, Verifier, VerificationError } from '@sigstore/verify';
import { parseSha256 } from '../src/verify.js';

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'release');
const read = (n: string) => fs.readFileSync(path.join(dir, `kubectl${n}`), 'utf8');

/**
 * UPSTREAM TRIPWIRE, not a feature test. Kubernetes publishes detached cosign
 * artifacts with no Rekor bundle, so verification would need zero tlog/timestamp
 * thresholds. In @sigstore/verify 4.1.5 that configuration is unsafe: the
 * certificate chain is validated only inside a per-timestamp loop, so with no
 * timestamps the chain is never checked and the code falls through to
 * `path[0].clone()` on undefined (a TypeError). That crash is the only thing
 * stopping a chain-unverified certificate from yielding a signer.
 * This runs offline (bundle is built from the digest; an empty trust root
 * suffices because the crash precedes any trust lookup). When sigstore-js fixes
 * this, the expectation below stops holding: that is the signal to implement
 * real signature verification and delete this test.
 */
describe('sigstore zero-threshold verification of the real v1.34.0 artifacts', () => {
  it('does not succeed, and fails by crashing rather than by a verification error', () => {
    const pem = Buffer.from(read('.cert').trim(), 'base64').toString();
    const der = Buffer.from(pem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, ''), 'base64');
    const bundle = toMessageSignatureBundle({
      digest: Buffer.from(parseSha256(read('.sha256')), 'hex'),
      signature: Buffer.from(read('.sig').trim(), 'base64'),
      certificate: der,
    });
    const empty = { mediaType: '', certificateAuthorities: [], tlogs: [], ctlogs: [], timestampAuthorities: [] };
    const verifier = new Verifier(toTrustMaterial(empty as never), {
      tlogThreshold: 0, ctlogThreshold: 0, timestampThreshold: 0,
    });
    const run = () => verifier.verify(toSignedEntity(bundle), {
      subjectAlternativeName: 'krel-staging@k8s-releng-prod.iam.gserviceaccount.com',
      extensions: { issuer: 'https://accounts.google.com' },
    });
    expect(run).toThrow(TypeError);
    expect(run).toThrow(/clone/);
    try { run(); } catch (e) { expect(e).not.toBeInstanceOf(VerificationError); }
  });
});
