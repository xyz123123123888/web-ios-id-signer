import { SIGNING_HISTORY_STORAGE_KEY, loadText, writeJson } from './storage';

/**
 * Free (personal team) provisioning profiles are valid for 7 days, so a
 * sideloaded app stops launching once that window closes. We keep a small
 * ledger of past signings to warn before it lapses.
 */
export const SIGNING_VALIDITY_DAYS = 7;

const MAX_RECORDS = 20;

export interface SigningRecord {
  bundleId: string;
  teamId: string;
  appleId: string;
  signedAtIso: string;
  expiresAtIso: string;
}

export interface RecordSigningInput {
  bundleId: string;
  teamId: string;
  appleId: string;
  signedAt?: Date;
}

function isSigningRecord(value: unknown): value is SigningRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const candidate = value as Partial<SigningRecord>;
  return (
    typeof candidate.bundleId === 'string' &&
    candidate.bundleId.length > 0 &&
    typeof candidate.teamId === 'string' &&
    typeof candidate.appleId === 'string' &&
    typeof candidate.signedAtIso === 'string' &&
    typeof candidate.expiresAtIso === 'string' &&
    !Number.isNaN(new Date(candidate.expiresAtIso).getTime())
  );
}

export function loadSigningHistory(): SigningRecord[] {
  const raw = loadText(SIGNING_HISTORY_STORAGE_KEY);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(isSigningRecord);
  } catch {
    return [];
  }
}

/** Record a successful sign, replacing any earlier entry for the same app. */
export function recordSigning(input: RecordSigningInput): SigningRecord[] {
  const signedAt = input.signedAt ?? new Date();
  const expiresAt = new Date(signedAt.getTime() + SIGNING_VALIDITY_DAYS * 24 * 60 * 60 * 1000);
  const record: SigningRecord = {
    bundleId: input.bundleId,
    teamId: input.teamId,
    appleId: input.appleId,
    signedAtIso: signedAt.toISOString(),
    expiresAtIso: expiresAt.toISOString(),
  };

  const next = [
    record,
    ...loadSigningHistory().filter(
      (item) => !(item.bundleId === record.bundleId && item.teamId === record.teamId),
    ),
  ].slice(0, MAX_RECORDS);
  writeJson(SIGNING_HISTORY_STORAGE_KEY, next);
  return next;
}

/** Whole days left before the signature lapses (negative once expired). */
export function daysRemaining(record: SigningRecord, now: Date = new Date()): number {
  const expiresAt = new Date(record.expiresAtIso).getTime();
  return Math.ceil((expiresAt - now.getTime()) / (24 * 60 * 60 * 1000));
}

/** Records that are expired or about to expire. */
export function findExpiringSignings(
  records: SigningRecord[],
  thresholdDays = 2,
  now: Date = new Date(),
): SigningRecord[] {
  return records
    .filter((record) => daysRemaining(record, now) <= thresholdDays)
    .sort((a, b) => new Date(a.expiresAtIso).getTime() - new Date(b.expiresAtIso).getTime());
}
