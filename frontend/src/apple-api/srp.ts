/**
 * Apple Grand Slam SRP-6a variant: RFC 5054 2048-bit group, SHA-256,
 * Apple's `noUsernameInX` deviation (username excluded from x).
 *
 * Independent rewrite on Web Crypto + BigInt; only protocol behavior,
 * parameter constants and data formats follow the reference implementation.
 */

/** RFC 5054 2048-bit safe prime (group descriptor from the reference params). */
const N_HEX =
  'AC6BDB41 324A9A9B F166DE5E 1389582F AF72B665 1987EE07 FC319294' +
  '3DB56050 A37329CB B4A099ED 8193E075 7767A13D D52312AB 4B03310D' +
  'CD7F48A9 DA04FD50 E8083969 EDB767B0 CF609517 9A163AB3 661A05FB' +
  'D5FAAAE8 2918A996 2F0B93B8 55F97993 EC975EEA A80D740A DBF4FF74' +
  '7359D041 D5C33EA7 1D281E44 6B14773B CA97B43A 23FB8016 76BD207A' +
  '436C6481 F1D2B907 8717461A 5B9D32E6 88F87748 544523B5 24B0D57D' +
  '5EA77A27 75D2ECFA 032CFBDB F52FB378 61602790 04E57AE6 AF874E73' +
  '03CE5329 9CCC041C 7BC308D8 2A5698F3 A8D0C382 71AE35F8 E9DBFBB6' +
  '94B5C803 D89F7AE4 35DE236D 525F5475 9B65E372 FCD68EF2 0FA7111F' +
  '9E4AFF73';

const N = BigInt(`0x${N_HEX.replace(/\s+/g, '')}`);
const G = 2n;
/** Byte length of N (2048 bits); every group element is padded to this. */
const N_BYTES = 256;

const encoder = new TextEncoder();

/** Convert a big-endian byte buffer to a BigInt. */
function fromBuffer(buf: Uint8Array): bigint {
  let hex = '';
  for (let i = 0; i < buf.length; i++) {
    hex += buf[i].toString(16).padStart(2, '0');
  }
  return hex.length ? BigInt(`0x${hex}`) : 0n;
}

/** Convert a BigInt to its minimal big-endian representation. */
function toBuffer(n: bigint): Uint8Array {
  if (n === 0n) return new Uint8Array([0]);
  let hex = n.toString(16);
  if (hex.length % 2) hex = `0${hex}`;
  const buf = new Uint8Array(hex.length / 2);
  for (let i = 0; i < buf.length; i++) {
    buf[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return buf;
}

/** Left-pad a buffer to exactly `len` bytes. */
function padTo(buf: Uint8Array, len: number): Uint8Array {
  if (buf.length > len) throw new Error('negative padding');
  if (buf.length === len) return buf;
  const result = new Uint8Array(len);
  result.set(buf, len - buf.length);
  return result;
}

/** Left-pad a group element to the 256-byte wire representation. */
function padToN(n: bigint): Uint8Array {
  return padTo(toBuffer(n), N_BYTES);
}

/** Modular exponentiation: base^exp mod mod. */
function powmod(base: bigint, exp: bigint, mod: bigint): bigint {
  base = ((base % mod) + mod) % mod;
  let result = 1n;
  while (exp > 0n) {
    if (exp & 1n) result = (result * base) % mod;
    exp >>= 1n;
    base = (base * base) % mod;
  }
  return result;
}

/** SHA-256 over the concatenation of the given parts. */
async function digest(...parts: Uint8Array[]): Promise<Uint8Array> {
  let total = 0;
  for (const p of parts) total += p.length;
  const buf = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    buf.set(p, offset);
    offset += p.length;
  }
  return new Uint8Array(await crypto.subtle.digest('SHA-256', buf));
}

/** Length-independent byte comparison. */
function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let mismatch = 0;
  for (let i = 0; i < a.length; i++) mismatch |= a[i] ^ b[i];
  return mismatch === 0;
}

function bytesToHex(bytes: Uint8Array): string {
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

/**
 * Derive the SRP password material P from the account password.
 *
 * d = SHA-256(UTF-8(password)); for `s2k` the raw 32 bytes feed PBKDF2,
 * for `s2k_fo` the lowercase hex ASCII of d (64 chars) does. Result is
 * PBKDF2-HMAC-SHA256(material, salt, iterations) -> 32 bytes.
 */
export async function derivePasswordKey(
  password: string,
  salt: Uint8Array,
  iterations: number,
  isS2k: boolean,
): Promise<Uint8Array> {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(password)));
  const material = isS2k ? d : encoder.encode(bytesToHex(d));
  const key = await crypto.subtle.importKey('raw', material, { name: 'PBKDF2' }, false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: new Uint8Array(salt), iterations, hash: 'SHA-256' },
    key,
    256,
  );
  return new Uint8Array(bits);
}

/**
 * SRP client for the Apple Grand Slam handshake.
 *
 * Flow: construct (password side), `start()` to obtain A, send A to the
 * server, then `complete()` with the server challenge to get M1; finally
 * `verifyM2()` against the server's proof. `sessionKey` (K) becomes
 * available once `complete()` resolves.
 */
export class GsaSrpClient {
  readonly username: string;
  private readonly password: string;
  private readonly salt: Uint8Array;
  private readonly iterations: number;
  private readonly isS2k: boolean;
  private a = 0n;
  private A: Uint8Array | null = null;
  private K: Uint8Array | null = null;
  private M2Expected: Uint8Array | null = null;

  constructor(
    username: string,
    password: string,
    salt: Uint8Array,
    iterations: number,
    isS2k: boolean,
  ) {
    this.username = username;
    this.password = password;
    this.salt = salt;
    this.iterations = iterations;
    this.isS2k = isS2k;
  }

  /** Generate the client secret a and public value A = g^a mod N. */
  start(): Uint8Array {
    const secret = crypto.getRandomValues(new Uint8Array(32));
    this.a = fromBuffer(secret);
    this.A = padToN(powmod(G, this.a, N));
    return this.A;
  }

  /**
   * Process the server challenge and produce the client proof M1 together
   * with the expected server proof M2.
   *
   * The challenge's salt `s` takes precedence over the constructor salt
   * (the server picks it during the init round).
   */
  async complete(challenge: {
    B: Uint8Array;
    s: Uint8Array;
  }): Promise<{ M1: Uint8Array; M2Expected: Uint8Array }> {
    if (!this.A) throw new Error('GsaSrpClient: start() must be called before complete()');
    if (challenge.B.length > N_BYTES) {
      throw new Error(`GsaSrpClient: B was ${challenge.B.length}, expected at most ${N_BYTES}`);
    }
    const B_buf = padToN(fromBuffer(challenge.B));
    const B = fromBuffer(B_buf);
    if (B <= 0n || B >= N) throw new Error("invalid server-supplied 'B', must be 1..N-1");

    const salt = challenge.s.length > 0 ? challenge.s : this.salt;
    const P = await derivePasswordKey(this.password, salt, this.iterations, this.isS2k);

    // Apple's noUsernameInX variant: x = H(s | H(":" || P)).
    const hashIP = await digest(encoder.encode(':'), P);
    const x = fromBuffer(await digest(salt, hashIP));
    // k = H(padToN(N) | padToN(g))
    const k = fromBuffer(await digest(padToN(N), padToN(G)));

    const A = this.A;
    // u = H(padToN(A) | padToN(B))
    const u = fromBuffer(await digest(A, B_buf));
    // S = (B - k * g^x) ^ (a + u*x) mod N  (base may be negative -> fix mod)
    const base = (((B - k * powmod(G, x, N)) % N) + N) % N;
    const S = padToN(powmod(base, this.a + u * x, N));
    // K = H(S) over the 256-byte padded S
    const K = await digest(S);

    // M1 = H( H(padToN(N)) xor H(padToN(g)) | H(username) | s | A | B | K )
    const hN = await digest(padToN(N));
    const hG = await digest(padToN(G));
    const hNxorHg = new Uint8Array(hN.length);
    for (let i = 0; i < hN.length; i++) hNxorHg[i] = hN[i] ^ hG[i];
    const hI = await digest(encoder.encode(this.username));
    const M1 = await digest(hNxorHg, hI, salt, A, B_buf, K);
    // M2 = H(A | M1 | K)
    const M2Expected = await digest(A, M1, K);

    this.K = K;
    this.M2Expected = M2Expected;
    return { M1, M2Expected };
  }

  /** Check the server's proof M2. Throws if complete() has not run. */
  verifyM2(M2: Uint8Array): boolean {
    if (!this.M2Expected) {
      throw new Error('GsaSrpClient: complete() must be called before verifyM2()');
    }
    return equalBytes(this.M2Expected, M2);
  }

  /** Session key K; available after complete() resolves. */
  get sessionKey(): Uint8Array {
    if (!this.K) {
      throw new Error('GsaSrpClient: session key unavailable before complete()');
    }
    return this.K;
  }
}

/** Exposed for tests: group parameters and the low-level helpers. */
export const srpInternals: Record<string, unknown> = {
  N,
  g: G,
  N_BYTES,
  padTo,
  padToN,
  powmod,
  fromBuffer,
  toBuffer,
  digest,
  equal: equalBytes,
};
