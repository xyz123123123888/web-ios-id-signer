import { describe, expect, it } from 'vitest';
import { derivePasswordKey, GsaSrpClient, srpInternals } from './srp';

const { N, g, padToN, powmod, fromBuffer, digest } = srpInternals;
const encoder = new TextEncoder();

interface ServerOutcome {
  B: Uint8Array;
  M1: Uint8Array;
  M2: Uint8Array;
  K: Uint8Array;
}

/**
 * Independent server-side SRP-6a computation for the Apple variant, used to
 * check the client proofs against a value the client itself did not produce.
 */
async function simulateServer(params: {
  username: string;
  password: string;
  salt: Uint8Array;
  iterations: number;
  isS2k: boolean;
  A: Uint8Array;
  b: bigint;
}): Promise<ServerOutcome> {
  const { username, password, salt, iterations, isS2k, A, b } = params;

  const P = await derivePasswordKey(password, salt, iterations, isS2k);
  const hashIP = await digest(encoder.encode(':'), P);
  const x = fromBuffer(await digest(salt, hashIP));
  const k = fromBuffer(await digest(padToN(N), padToN(g)));

  const v = powmod(g, x, N);
  const B = ((k * v + powmod(g, b, N)) % N);
  const B_buf = padToN(B);

  const u = fromBuffer(await digest(A, B_buf));
  const S = padToN(powmod((fromBuffer(A) * powmod(v, u, N)) % N, b, N));
  const K = await digest(S);

  const hN = await digest(padToN(N));
  const hG = await digest(padToN(g));
  const hNxorHg = new Uint8Array(hN.length);
  for (let i = 0; i < hN.length; i++) hNxorHg[i] = hN[i] ^ hG[i];
  const M1 = await digest(hNxorHg, await digest(encoder.encode(username)), salt, A, B_buf, K);
  const M2 = await digest(A, M1, K);

  return { B: B_buf, M1, M2, K };
}

const SALT = new Uint8Array(32).fill(7);
const ITERATIONS = 1000;

describe('derivePasswordKey', () => {
  it('is deterministic and 32 bytes', async () => {
    const first = await derivePasswordKey('hunter2', SALT, ITERATIONS, true);
    const second = await derivePasswordKey('hunter2', SALT, ITERATIONS, true);
    expect(first).toHaveLength(32);
    expect(first).toEqual(second);
  });

  it('differs between the s2k and s2k_fo material', async () => {
    const s2k = await derivePasswordKey('hunter2', SALT, ITERATIONS, true);
    const s2kFo = await derivePasswordKey('hunter2', SALT, ITERATIONS, false);
    expect(s2k).not.toEqual(s2kFo);
  });

  it('depends on the salt and iteration count', async () => {
    const base = await derivePasswordKey('hunter2', SALT, ITERATIONS, true);
    const otherSalt = await derivePasswordKey('hunter2', new Uint8Array(32).fill(9), ITERATIONS, true);
    const otherIterations = await derivePasswordKey('hunter2', SALT, ITERATIONS + 1, true);
    expect(base).not.toEqual(otherSalt);
    expect(base).not.toEqual(otherIterations);
  });
});

describe('GsaSrpClient', () => {
  it('produces a server-verifiable M1/M2 exchange', async () => {
    const client = new GsaSrpClient('user@example.com', 'hunter2', SALT, ITERATIONS, true);
    const A = client.start();
    expect(A).toHaveLength(256);

    const server = await simulateServer({
      username: 'user@example.com',
      password: 'hunter2',
      salt: SALT,
      iterations: ITERATIONS,
      isS2k: true,
      A,
      b: 0x1234567890abcdefn,
    });

    const { M1, M2Expected } = await client.complete({ B: server.B, s: SALT });

    expect(M1).toEqual(server.M1);
    expect(M2Expected).toEqual(server.M2);
    expect(client.verifyM2(server.M2)).toBe(true);
    expect(client.sessionKey).toEqual(server.K);
  });

  it('uses the s2k_fo material when the server advertises it', async () => {
    const client = new GsaSrpClient('user@example.com', 'hunter2', SALT, ITERATIONS, false);
    const A = client.start();

    const server = await simulateServer({
      username: 'user@example.com',
      password: 'hunter2',
      salt: SALT,
      iterations: ITERATIONS,
      isS2k: false,
      A,
      b: 0xdeadbeefn,
    });

    const { M1 } = await client.complete({ B: server.B, s: SALT });
    expect(M1).toEqual(server.M1);
    expect(client.verifyM2(server.M2)).toBe(true);
  });

  it('rejects a tampered server proof', async () => {
    const client = new GsaSrpClient('user@example.com', 'hunter2', SALT, ITERATIONS, true);
    const A = client.start();
    const server = await simulateServer({
      username: 'user@example.com',
      password: 'hunter2',
      salt: SALT,
      iterations: ITERATIONS,
      isS2k: true,
      A,
      b: 42n,
    });
    await client.complete({ B: server.B, s: SALT });

    const tampered = new Uint8Array(server.M2);
    tampered[0] ^= 0xff;
    expect(client.verifyM2(tampered)).toBe(false);
  });

  it('rejects out-of-range server public values', async () => {
    const client = new GsaSrpClient('user@example.com', 'hunter2', SALT, ITERATIONS, true);
    client.start();
    await expect(client.complete({ B: new Uint8Array([0]), s: SALT })).rejects.toThrow(
      /invalid server-supplied 'B'/,
    );
  });

  it('requires start() before complete() and complete() before verifyM2()', async () => {
    const fresh = new GsaSrpClient('user@example.com', 'hunter2', SALT, ITERATIONS, true);
    await expect(fresh.complete({ B: SALT, s: SALT })).rejects.toThrow(/start\(\)/);
    expect(() => fresh.verifyM2(new Uint8Array(32))).toThrow(/complete\(\)/);
    expect(() => fresh.sessionKey).toThrow(/complete\(\)/);
  });
});
