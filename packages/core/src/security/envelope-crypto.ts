import crypto from 'node:crypto';

const STREAM_MAGIC = Buffer.from('FRENC1', 'ascii'); // 6 bytes
const HEADER_LEN = 6 + 2 + 12 + 16 + 32; // 68 bytes
const CHUNK_SIZE = 64 * 1024;
const MAX_FRAME_CT_LEN = CHUNK_SIZE + 64;

export interface EncryptedSecret {
  blob: string;
  keyVersion: number;
}

export class EnvelopeCrypto {
  private readonly keys: Record<number, Buffer>;
  private readonly currentVersion: number;

  constructor(keys: Record<number, Buffer>, currentVersion: number) {
    if (!keys[currentVersion] || keys[currentVersion].length !== 32) {
      throw new Error(`EnvelopeCrypto missing valid 32-byte KEK for version ${currentVersion}.`);
    }
    this.keys = keys;
    this.currentVersion = currentVersion;
  }

  private getKek(version: number): Buffer {
    const kek = this.keys[version];
    if (!kek || kek.length !== 32) {
      throw new Error(`Unknown encryption KEK version ${version}.`);
    }
    return kek;
  }

  encryptSecret(plaintext: string, orgId: string): EncryptedSecret {
    const kek = this.getKek(this.currentVersion);
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', kek, iv);
    cipher.setAAD(Buffer.from(orgId, 'utf8'));
    const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    const payload = JSON.stringify({
      v: this.currentVersion,
      iv: iv.toString('base64url'),
      tag: tag.toString('base64url'),
      ct: ct.toString('base64url'),
    });
    return {
      blob: Buffer.from(payload, 'utf8').toString('base64url'),
      keyVersion: this.currentVersion,
    };
  }

  decryptSecret(blob: string, orgId: string, keyVersion?: number): string {
    const parsed = JSON.parse(Buffer.from(blob, 'base64url').toString('utf8')) as {
      v: number;
      iv: string;
      tag: string;
      ct: string;
    };
    if (
      !parsed ||
      typeof parsed.iv !== 'string' ||
      typeof parsed.tag !== 'string' ||
      typeof parsed.ct !== 'string'
    ) {
      throw new Error('Malformed encrypted secret payload.');
    }
    const iv = Buffer.from(parsed.iv, 'base64url');
    const tag = Buffer.from(parsed.tag, 'base64url');
    if (iv.length !== 12 || tag.length !== 16) {
      throw new Error('Invalid AES-GCM IV or authentication tag length.');
    }
    const ver = keyVersion ?? parsed.v;
    const kek = this.getKek(ver);
    const decipher = crypto.createDecipheriv('aes-256-gcm', kek, iv);
    decipher.setAAD(Buffer.from(orgId, 'utf8'));
    decipher.setAuthTag(tag);
    const pt = Buffer.concat([decipher.update(Buffer.from(parsed.ct, 'base64url')), decipher.final()]);
    return pt.toString('utf8');
  }

  async *encryptStream(source: AsyncIterable<Buffer | Uint8Array>, orgId: string): AsyncIterable<Buffer> {
    const kek = this.getKek(this.currentVersion);
    const dek = crypto.randomBytes(32);
    const wrapIv = crypto.randomBytes(12);
    const wrapCipher = crypto.createCipheriv('aes-256-gcm', kek, wrapIv);
    wrapCipher.setAAD(Buffer.from(orgId, 'utf8'));
    const wrappedDek = Buffer.concat([wrapCipher.update(dek), wrapCipher.final()]);
    const wrapTag = wrapCipher.getAuthTag();

    const header = Buffer.alloc(HEADER_LEN);
    STREAM_MAGIC.copy(header, 0);
    header.writeUInt16BE(this.currentVersion, 6);
    wrapIv.copy(header, 8);
    wrapTag.copy(header, 20);
    wrappedDek.copy(header, 36);
    yield header;

    const ivPrefix = crypto.randomBytes(4);
    const orgBuf = Buffer.from(orgId, 'utf8');
    let chunkIdx = 0;
    let pending: Buffer = Buffer.alloc(0);

    const emitChunk = (plain: Buffer, isFinal: number): Buffer => {
      const iv = Buffer.alloc(12);
      ivPrefix.copy(iv, 0);
      iv.writeBigUInt64BE(BigInt(chunkIdx), 4);
      const aad = Buffer.alloc(orgBuf.length + 5);
      orgBuf.copy(aad, 0);
      aad.writeUInt32BE(chunkIdx, orgBuf.length);
      aad.writeUInt8(isFinal, orgBuf.length + 4);

      const cipher = crypto.createCipheriv('aes-256-gcm', dek, iv);
      cipher.setAAD(aad);
      const ct = Buffer.concat([cipher.update(plain), cipher.final()]);
      const tag = cipher.getAuthTag();

      const frame = Buffer.alloc(4 + 1 + 12 + 16 + ct.length);
      frame.writeUInt32BE(ct.length, 0);
      frame.writeUInt8(isFinal, 4);
      iv.copy(frame, 5);
      tag.copy(frame, 17);
      ct.copy(frame, 33);
      chunkIdx++;
      return frame;
    };

    for await (const raw of source) {
      const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
      pending = pending.length > 0 ? Buffer.concat([pending, buf]) : buf;
      while (pending.length > CHUNK_SIZE) {
        const slice = pending.subarray(0, CHUNK_SIZE);
        pending = pending.subarray(CHUNK_SIZE);
        yield emitChunk(slice, 0);
      }
    }

    // Always emit final chunk with isFinal = 1
    yield emitChunk(pending, 1);
  }

  async *decryptStream(source: AsyncIterable<Buffer | Uint8Array>, orgId: string): AsyncIterable<Buffer> {
    let buf: Buffer = Buffer.alloc(0);
    let dek: Buffer | null = null;
    let expectedChunkIdx = 0;
    let sawFinal = false;
    const orgBuf = Buffer.from(orgId, 'utf8');

    for await (const raw of source) {
      const part = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
      buf = buf.length > 0 ? Buffer.concat([buf, part]) : part;

      if (!dek) {
        if (buf.length < HEADER_LEN) continue;
        const magic = buf.subarray(0, 6);
        if (!magic.equals(STREAM_MAGIC)) {
          throw new Error('Invalid encrypted snapshot stream header.');
        }
        const keyVer = buf.readUInt16BE(6);
        const wrapIv = buf.subarray(8, 20);
        const wrapTag = buf.subarray(20, 36);
        const wrappedDek = buf.subarray(36, 68);
        buf = buf.subarray(HEADER_LEN);

        const kek = this.getKek(keyVer);
        const unwrap = crypto.createDecipheriv('aes-256-gcm', kek, wrapIv);
        unwrap.setAAD(orgBuf);
        unwrap.setAuthTag(wrapTag);
        dek = Buffer.concat([unwrap.update(wrappedDek), unwrap.final()]);
      }

      while (buf.length >= 33) {
        const ctLen = buf.readUInt32BE(0);
        if (ctLen > MAX_FRAME_CT_LEN) {
          throw new Error(`Encrypted snapshot frame exceeds maximum chunk size (${ctLen} bytes).`);
        }
        const frameLen = 33 + ctLen;
        if (buf.length < frameLen) break;

        if (sawFinal) {
          throw new Error('Unexpected trailing data after final encrypted chunk.');
        }

        const isFinal = buf.readUInt8(4);
        const iv = buf.subarray(5, 17);
        const tag = buf.subarray(17, 33);
        const ct = buf.subarray(33, frameLen);
        buf = buf.subarray(frameLen);

        const aad = Buffer.alloc(orgBuf.length + 5);
        orgBuf.copy(aad, 0);
        aad.writeUInt32BE(expectedChunkIdx, orgBuf.length);
        aad.writeUInt8(isFinal, orgBuf.length + 4);

        const decipher = crypto.createDecipheriv('aes-256-gcm', dek, iv);
        decipher.setAAD(aad);
        decipher.setAuthTag(tag);
        const plain = Buffer.concat([decipher.update(ct), decipher.final()]);
        expectedChunkIdx++;
        if (isFinal === 1) sawFinal = true;
        if (plain.length > 0) yield plain;
      }
    }

    if (!dek || !sawFinal || buf.length > 0) {
      throw new Error('Truncated or incomplete encrypted snapshot stream.');
    }
  }
}
