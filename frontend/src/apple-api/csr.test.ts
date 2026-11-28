import { webcrypto } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { generateCSR } from './csr';

// happy-dom does not always expose SubtleCrypto; the module under test uses
// the global WebCrypto API, so make sure one is present.
if (!globalThis.crypto?.subtle) {
  Object.defineProperty(globalThis, 'crypto', {
    configurable: true,
    value: webcrypto as unknown as Crypto,
  });
}

interface Tlv {
  tag: number;
  start: number;
  bodyStart: number;
  bodyEnd: number;
  next: number;
}

function readTlv(bytes: Uint8Array, offset: number): Tlv {
  const tag = bytes[offset];
  let length = bytes[offset + 1];
  let header = 2;
  if (length & 0x80) {
    const count = length & 0x7f;
    length = 0;
    for (let i = 0; i < count; i++) length = (length << 8) | bytes[offset + 2 + i];
    header = 2 + count;
  }
  const bodyStart = offset + header;
  return { tag, start: offset, bodyStart, bodyEnd: bodyStart + length, next: bodyStart + length };
}

function pemToDer(pem: string): Uint8Array {
  const base64 = pem
    .replace(/-----BEGIN CERTIFICATE REQUEST-----/, '')
    .replace(/-----END CERTIFICATE REQUEST-----/, '')
    .replace(/\s+/g, '');
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

describe('generateCSR', () => {
  it('emits a signed PKCS#10 request whose signature verifies', async () => {
    const keyPair = (await crypto.subtle.generateKey(
      {
        name: 'RSASSA-PKCS1-v1_5',
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: 'SHA-1',
      },
      true,
      ['sign', 'verify'],
    )) as CryptoKeyPair;

    const pem = new TextDecoder().decode(
      await generateCSR(keyPair.publicKey, keyPair.privateKey, 'My iPhone Signing'),
    );

    expect(pem).toContain('-----BEGIN CERTIFICATE REQUEST-----');
    expect(pem).toContain('-----END CERTIFICATE REQUEST-----');

    const der = pemToDer(pem);
    const outer = readTlv(der, 0);
    expect(outer.tag).toBe(0x30);
    expect(outer.next).toBe(der.length);

    const info = readTlv(der, outer.bodyStart);
    const algorithm = readTlv(der, info.next);
    const bitString = readTlv(der, algorithm.next);

    expect(info.tag).toBe(0x30);
    expect(algorithm.tag).toBe(0x30);
    expect(bitString.tag).toBe(0x03);
    expect(bitString.bodyEnd).toBe(outer.bodyEnd);
    // BitString: leading unused-bits byte, then the RSA signature.
    expect(der[bitString.bodyStart]).toBe(0x00);

    const signature = der.slice(bitString.bodyStart + 1, bitString.bodyEnd);
    const verified = await crypto.subtle.verify(
      { name: 'RSASSA-PKCS1-v1_5' },
      keyPair.publicKey,
      signature,
      der.slice(info.start, info.next),
    );
    expect(verified).toBe(true);

    // The common name is carried as UTF8String inside the subject.
    const commonName = new TextEncoder().encode('My iPhone Signing');
    const haystack = new TextDecoder('latin1').decode(der);
    expect(haystack).toContain(new TextDecoder('latin1').decode(commonName));
  });
});
