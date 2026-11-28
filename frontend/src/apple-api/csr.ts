/**
 * PKCS#10 CSR generation on top of WebCrypto.
 *
 * The portal only accepts `csrContent` as a PEM CSR signed with
 * sha1WithRSAEncryption, and there is no browser API that emits one. DER is
 * small and regular, so we hand-encode the envelope: CertificationRequestInfo
 * (version, subject, SubjectPublicKeyInfo, empty attributes) plus a detached
 * RSASSA-PKCS1-v1_5 / SHA-1 signature over those bytes.
 */

const OID_SHA1_WITH_RSA = [0x06, 0x05, 0x2b, 0x0e, 0x03, 0x02, 0x1d];
const OID_COMMON_NAME = [0x06, 0x03, 0x55, 0x04, 0x03];
const DER_NULL = [0x05, 0x00];
const DER_INTEGER_ZERO = [0x02, 0x01, 0x00];

/** Encode a DER length field (definite form, short or long). */
function encodeLength(length: number): number[] {
  if (length < 0x80) return [length];
  const bytes: number[] = [];
  let remaining = length;
  while (remaining > 0) {
    bytes.unshift(remaining & 0xff);
    remaining >>= 8;
  }
  return [0x80 | bytes.length, ...bytes];
}

function tlv(tag: number, body: number[]): number[] {
  return [tag, ...encodeLength(body.length), ...body];
}

const SEQUENCE = 0x30;
const SET = 0x31;
const BIT_STRING = 0x03;
const UTF8_STRING = 0x0c;

function concat(...chunks: number[][]): number[] {
  return chunks.flat();
}

function encodeSubject(commonName: string): number[] {
  const encodedName = new TextEncoder().encode(commonName);
  const attribute = tlv(
    SEQUENCE,
    concat(OID_COMMON_NAME, tlv(UTF8_STRING, Array.from(encodedName))),
  );
  return tlv(SEQUENCE, tlv(SET, attribute));
}

function pemWrap(base64: string, label: string): string {
  const lines = base64.match(/.{1,64}/g) ?? [];
  return `-----BEGIN ${label}-----\n${lines.join('\n')}\n-----END ${label}-----\n`;
}

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
  }
  return btoa(binary);
}

/**
 * Build a PEM-encoded PKCS#10 certification request for `commonName`.
 *
 * `publicKey` must be an extractable RSASSA-PKCS1-v1_5 key; its SPKI is copied
 * verbatim into the request, so what the portal signs is exactly what zsign
 * later uses to re-sign the app.
 */
export async function generateCSR(
  publicKey: CryptoKey,
  privateKey: CryptoKey,
  commonName: string,
): Promise<Uint8Array> {
  const spki = new Uint8Array(await crypto.subtle.exportKey('spki', publicKey));

  const certificationRequestInfo = tlv(
    SEQUENCE,
    concat(
      DER_INTEGER_ZERO,
      encodeSubject(commonName),
      Array.from(spki),
      // attributes [0] IMPLICIT SET OF Attribute, empty
      tlv(0xa0, []),
    ),
  );

  const signature = new Uint8Array(
    await crypto.subtle.sign(
      { name: 'RSASSA-PKCS1-v1_5' },
      privateKey,
      new Uint8Array(certificationRequestInfo),
    ),
  );

  const certificationRequest = tlv(
    SEQUENCE,
    concat(
      certificationRequestInfo,
      tlv(SEQUENCE, concat(OID_SHA1_WITH_RSA, DER_NULL)),
      tlv(BIT_STRING, [0x00, ...Array.from(signature)]),
    ),
  );

  const pem = pemWrap(toBase64(new Uint8Array(certificationRequest)), 'CERTIFICATE REQUEST');
  return new TextEncoder().encode(pem);
}
