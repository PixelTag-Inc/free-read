import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import { EnvelopeCrypto } from '../../src/security/envelope-crypto.ts';

async function collectStream(stream: AsyncIterable<Buffer>): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of stream) {
    chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
  }
  return Buffer.concat(chunks);
}

describe('EnvelopeCrypto (Slice 4)', () => {
  it('encrypts and decrypts secrets with orgId AAD binding and KEK version rotation', () => {
    const keyV1 = crypto.randomBytes(32);
    const keyV2 = crypto.randomBytes(32);

    const cryptoV1 = new EnvelopeCrypto({ 1: keyV1 }, 1);
    const enc1 = cryptoV1.encryptSecret('refresh_token_secret_123', '00D000000000001EAA');
    assert.equal(enc1.keyVersion, 1);

    // Wrong orgId AAD must fail authentication
    assert.throws(() => {
      cryptoV1.decryptSecret(enc1.blob, '00D000000000002EAA', enc1.keyVersion);
    });

    // Tampered blob must fail
    const decoded = JSON.parse(Buffer.from(enc1.blob, 'base64url').toString('utf8')) as {
      iv: string;
      tag: string;
      ct: string;
    };
    const tamperedCt = Buffer.from(decoded.ct, 'base64url');
    tamperedCt[0] ^= 0xff;
    const badBlob = Buffer.from(
      JSON.stringify({ ...decoded, ct: tamperedCt.toString('base64url') }),
      'utf8',
    ).toString('base64url');
    assert.throws(() => {
      cryptoV1.decryptSecret(badBlob, '00D000000000001EAA', enc1.keyVersion);
    });

    // Rotate KEK to v2 while retaining v1 for decryption
    const cryptoV2 = new EnvelopeCrypto({ 1: keyV1, 2: keyV2 }, 2);
    assert.equal(
      cryptoV2.decryptSecret(enc1.blob, '00D000000000001EAA', 1),
      'refresh_token_secret_123',
    );
    const enc2 = cryptoV2.encryptSecret('new_secret_456', '00D000000000001EAA');
    assert.equal(enc2.keyVersion, 2);
    assert.equal(cryptoV2.decryptSecret(enc2.blob, '00D000000000001EAA', 2), 'new_secret_456');
  });

  it('encrypts and decrypts multi-chunk streams and detects wrong orgId or truncation', async () => {
    const keyV1 = crypto.randomBytes(32);
    const ec = new EnvelopeCrypto({ 1: keyV1 }, 1);
    const orgId = '00D000000000001EAA';
    const payload = crypto.randomBytes(150 * 1024); // > 2 chunks at 64 KB

    const encBuf = await collectStream(ec.encryptStream(Readable.from([payload]), orgId));
    const decBuf = await collectStream(ec.decryptStream(Readable.from([encBuf]), orgId));
    assert.deepEqual(decBuf, payload);

    // Wrong orgId fails
    await assert.rejects(() => collectStream(ec.decryptStream(Readable.from([encBuf]), '00D000000000009EAA')));

    // Truncated stream (missing final chunk) fails
    const truncated = encBuf.subarray(0, encBuf.length - 1024);
    await assert.rejects(() => collectStream(ec.decryptStream(Readable.from([truncated]), orgId)));

    // Oversized frame ctLen (> MAX_FRAME_CT_LEN) is rejected immediately without buffering
    const forgedFrame = Buffer.from(encBuf);
    forgedFrame.writeUInt32BE(500 * 1024 * 1024, 68);
    await assert.rejects(
      () => collectStream(ec.decryptStream(Readable.from([forgedFrame.subarray(0, 128)]), orgId)),
      /exceeds maximum chunk size/,
    );

    // Invalid IV or tag length in decryptSecret rejected
    const encSecret = ec.encryptSecret('hello', orgId);
    const parsedSecret = JSON.parse(Buffer.from(encSecret.blob, 'base64url').toString('utf8')) as {
      v: number;
      iv: string;
      tag: string;
      ct: string;
    };
    const shortTagBlob = Buffer.from(
      JSON.stringify({ ...parsedSecret, tag: Buffer.from([1, 2, 3, 4]).toString('base64url') }),
      'utf8',
    ).toString('base64url');
    assert.throws(() => ec.decryptSecret(shortTagBlob, orgId), /Invalid AES-GCM IV or authentication tag length/);
  });
});
