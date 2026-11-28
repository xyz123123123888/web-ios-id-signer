import { beforeEach, describe, expect, it } from 'vitest';
import {
  SIGNING_VALIDITY_DAYS,
  daysRemaining,
  findExpiringSignings,
  loadSigningHistory,
  recordSigning,
} from './signing-history';

const KEY = 'webmuxd:signing-history';

beforeEach(() => {
  window.localStorage.clear();
});

describe('signing-history', () => {
  it('records a signing with a 7-day expiry window', () => {
    const signedAt = new Date('2026-01-01T00:00:00.000Z');
    const [record] = recordSigning({
      bundleId: 'com.example.app',
      teamId: 'TEAM1',
      appleId: 'user@example.com',
      signedAt,
    });

    expect(record.bundleId).toBe('com.example.app');
    expect(record.expiresAtIso).toBe(
      new Date(signedAt.getTime() + SIGNING_VALIDITY_DAYS * 86_400_000).toISOString(),
    );
    expect(loadSigningHistory()).toHaveLength(1);
  });

  it('replaces the previous entry for the same bundle instead of duplicating', () => {
    recordSigning({
      bundleId: 'com.example.app',
      teamId: 'TEAM1',
      appleId: 'user@example.com',
      signedAt: new Date('2026-01-01T00:00:00.000Z'),
    });
    const next = recordSigning({
      bundleId: 'com.example.app',
      teamId: 'TEAM1',
      appleId: 'user@example.com',
      signedAt: new Date('2026-01-03T00:00:00.000Z'),
    });

    expect(next).toHaveLength(1);
    expect(next[0].signedAtIso).toBe('2026-01-03T00:00:00.000Z');
  });

  it('keeps entries for different teams separate', () => {
    recordSigning({ bundleId: 'com.example.app', teamId: 'A', appleId: 'u@e.com' });
    const next = recordSigning({ bundleId: 'com.example.app', teamId: 'B', appleId: 'u@e.com' });
    expect(next).toHaveLength(2);
  });

  it('computes whole days remaining, negative once expired', () => {
    const record = {
      bundleId: 'com.example.app',
      teamId: 'T',
      appleId: 'u@e.com',
      signedAtIso: '2026-01-01T00:00:00.000Z',
      expiresAtIso: '2026-01-08T00:00:00.000Z',
    };

    expect(daysRemaining(record, new Date('2026-01-01T00:00:00.000Z'))).toBe(7);
    expect(daysRemaining(record, new Date('2026-01-07T00:00:00.000Z'))).toBe(1);
    expect(daysRemaining(record, new Date('2026-01-09T00:00:00.000Z'))).toBe(-1);
  });

  it('flags records expiring within the threshold, most urgent first', () => {
    const records = [
      {
        bundleId: 'com.fresh',
        teamId: 'T',
        appleId: 'u@e.com',
        signedAtIso: '2026-01-05T00:00:00.000Z',
        expiresAtIso: '2026-01-12T00:00:00.000Z',
      },
      {
        bundleId: 'com.expiring',
        teamId: 'T',
        appleId: 'u@e.com',
        signedAtIso: '2026-01-02T00:00:00.000Z',
        expiresAtIso: '2026-01-09T00:00:00.000Z',
      },
      {
        bundleId: 'com.expired',
        teamId: 'T',
        appleId: 'u@e.com',
        signedAtIso: '2025-12-20T00:00:00.000Z',
        expiresAtIso: '2025-12-27T00:00:00.000Z',
      },
    ];

    const now = new Date('2026-01-07T12:00:00.000Z');
    const flagged = findExpiringSignings(records, 2, now);
    expect(flagged.map((r) => r.bundleId)).toEqual(['com.expired', 'com.expiring']);
  });

  it('ignores malformed storage payloads', () => {
    window.localStorage.setItem(KEY, '{not json');
    expect(loadSigningHistory()).toEqual([]);

    window.localStorage.setItem(KEY, JSON.stringify([{ bundleId: 'x' }, null, 42]));
    expect(loadSigningHistory()).toEqual([]);
  });
});
