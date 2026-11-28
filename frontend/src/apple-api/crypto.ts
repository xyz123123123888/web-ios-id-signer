/**
 * GSA session crypto: decrypting the `spd` payload and the `apptokens`
 * response, plus the apptokens request checksum.
 *
 * Independent rewrite on Web Crypto; key labels, framing (magic/iv/tag
 * layout) and message concatenation follow the reference implementation.
 */

const encoder = new TextEncoder();

/** HMAC-SHA256(key, data). */
async function hmacSha256(key: Uint8Array, data: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    new Uint8Array(key),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  return new Uint8Array(await crypto.subtle.sign('HMAC', cryptoKey, new Uint8Array(data)));
}

/** Derive a named 32-byte session sub-key: HMAC-SHA256(sessionKey, label). */
function deriveSessionSubKey(sessionKey: Uint8Array, label: string): Promise<Uint8Array<ArrayBuffer>> {
  return hmacSha256(sessionKey, encoder.encode(label));
}

/**
 * Lenient PKCS#7 removal: returns the data unchanged when the trailing
 * bytes are not a well-formed 1..16 padding block.
 */
function removePKCS7Padding(data: Uint8Array): Uint8Array {
  if (data.length === 0) return data;
  const padLen = data[data.length - 1];
  if (padLen > data.length || padLen === 0 || padLen > 16) return data;
  for (let i = 0; i < padLen; i++) {
    if (data[data.length - 1 - i] !== padLen) return data;
  }
  return data.slice(0, data.length - padLen);
}

/**
 * Decrypt the `spd` blob from the SRP complete response.
 * AES-256-CBC with key = HMAC(sessionKey, "extra data key:") and
 * iv = first 16 bytes of HMAC(sessionKey, "extra data iv:"),
 * PKCS#7 unpadded.
 */
export async function decryptSpd(encrypted: Uint8Array, sessionKey: Uint8Array): Promise<Uint8Array> {
  const [key, iv] = await Promise.all([
    deriveSessionSubKey(sessionKey, 'extra data key:'),
    deriveSessionSubKey(sessionKey, 'extra data iv:'),
  ]);
  const cryptoKey = await crypto.subtle.importKey('raw', key, { name: 'AES-CBC' }, false, ['decrypt']);
  const plain = await crypto.subtle.decrypt(
    { name: 'AES-CBC', iv: iv.slice(0, 16) },
    cryptoKey,
    new Uint8Array(encrypted),
  );
  return removePKCS7Padding(new Uint8Array(plain));
}

/**
 * Decrypt the `et` (encrypted auth token) field from the apptokens response.
 *
 * Wire format: ASCII "XYZ" (3-byte magic) | iv(16) | ciphertext | GCM tag(16).
 * The key is the session key (`sk` from the spd payload) used raw as an
 * AES-256-GCM key; the 3-byte magic is authenticated as additional data.
 */
export async function decryptApptokens(encrypted: Uint8Array, sessionKey: Uint8Array): Promise<Uint8Array> {
  if (encrypted.length < 35) {
    throw new Error(`apptokens payload too short: ${encrypted.length} bytes`);
  }
  if (encrypted[0] !== 0x58 || encrypted[1] !== 0x59 || encrypted[2] !== 0x5a) {
    throw new Error('apptokens payload has invalid magic');
  }
  const magic = encrypted.slice(0, 3);
  const iv = encrypted.slice(3, 19);
  // ciphertext followed by the trailing 16-byte GCM tag
  const sealed = encrypted.slice(19);
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    new Uint8Array(sessionKey),
    { name: 'AES-GCM' },
    false,
    ['decrypt'],
  );
  try {
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv, additionalData: magic, tagLength: 128 },
      cryptoKey,
      sealed,
    );
    return new Uint8Array(plain);
  } catch {
    throw new Error('Failed to decrypt auth token');
  }
}

/**
 * Checksum for the apptokens request: HMAC-SHA256 keyed with the session
 * key (`sk`) over the UTF-8 concatenation
 * "apptokens" | adsid | app1 | app2 | ... (no separators).
 */
export async function createAppTokensChecksum(
  sessionKey: Uint8Array,
  adsid: string,
  apps: string[],
): Promise<Uint8Array> {
  const parts: Uint8Array[] = [encoder.encode('apptokens'), encoder.encode(adsid)];
  for (const app of apps) parts.push(encoder.encode(app));
  let total = 0;
  for (const p of parts) total += p.length;
  const message = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    message.set(p, offset);
    offset += p.length;
  }
  return hmacSha256(sessionKey, message);
}
