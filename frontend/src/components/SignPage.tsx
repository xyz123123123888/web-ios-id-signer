import { Button } from './ui/Button';
import { DropZone } from './DropZone';
import { DevicePicker } from './DevicePicker';
import type { StoredAccountSummary } from '../lib/account-session';
import { daysRemaining, type SigningRecord } from '../lib/signing-history';

interface SignPageProps {
  file: File | null;
  onFileChange: (file: File | null) => void;

  accounts: StoredAccountSummary[];
  activeAccountKey: string | null;
  onAccountChange: (key: string) => void;

  knownUdids: string[];
  connectedUdid: string | null;
  selectedUdid: string;
  onSelectedUdidChange: (value: string) => void;

  onPair: () => void;
  pairBusy: boolean;
  pairDisabled: boolean;

  onSign: () => void;
  signBusy: boolean;
  signDisabled: boolean;

  onInstall: () => void;
  installBusy: boolean;
  installDisabled: boolean;

  /** Previously signed apps whose 7-day signature is expiring or expired. */
  expiringSignings?: SigningRecord[];
}

function accountKey(s: StoredAccountSummary): string {
  return `${s.appleId.trim().toLowerCase()}::${s.teamId.trim().toUpperCase()}`;
}

export function SignPage({
  file,
  onFileChange,
  accounts,
  activeAccountKey,
  onAccountChange,
  knownUdids,
  connectedUdid,
  selectedUdid,
  onSelectedUdidChange,
  onPair,
  pairBusy,
  pairDisabled,
  onSign,
  signBusy,
  signDisabled,
  onInstall,
  installBusy,
  installDisabled,
  expiringSignings = [],
}: SignPageProps) {
  return (
    <section className="space-y-6 anim-in">
      <div>
        <h1 className="text-[clamp(1.75rem,3.5vw,2.1rem)] font-semibold tracking-tight text-ink">Sign &amp; Install</h1>
        <p className="mt-2 text-[14.5px] text-muted">Drop an .ipa, then sign and install onto your paired device.</p>
      </div>

      <DropZone file={file} onFileChange={onFileChange} />

      {expiringSignings.length > 0 && (
        <div className="rounded-lg border border-amber-300/60 bg-amber-50 px-4 py-3 text-[13px] text-amber-900">
          <p className="font-medium">Signature expiring soon</p>
          <ul className="mt-1 space-y-0.5">
            {expiringSignings.map((record) => {
              const left = daysRemaining(record);
              return (
                <li key={`${record.bundleId}::${record.teamId}`}>
                  <span className="font-mono text-[12px]">{record.bundleId}</span>
                  {' — '}
                  {left > 0 ? `${left} day${left === 1 ? '' : 's'} left` : 'expired'}
                  . Sign and install again to renew.
                </li>
              );
            })}
          </ul>
        </div>
      )}

      <div>
        <label htmlFor="account-select" className="mb-1.5 block text-[12.5px] font-medium text-muted">
          Signing Account
        </label>
        <select
          id="account-select"
          className="field-input field-select"
          value={activeAccountKey ?? ''}
          onChange={(e) => onAccountChange(e.target.value)}
        >
          <option value="">{accounts.length > 0 ? 'Select account' : 'No account'}</option>
          {accounts.map((acct) => {
            const key = accountKey(acct);
            return (
              <option key={key} value={key}>
                {acct.appleId} / {acct.teamId}
              </option>
            );
          })}
        </select>
      </div>

      <DevicePicker
        knownUdids={knownUdids}
        connectedUdid={connectedUdid}
        selectedUdid={selectedUdid}
        onSelectedChange={onSelectedUdidChange}
        onPair={onPair}
        pairing={pairBusy}
        pairDisabled={pairDisabled}
      />

      <div className="flex flex-wrap items-center justify-end gap-2">
        <Button
          variant="ghost"
          busy={signBusy}
          busyLabel="Signing…"
          disabled={signDisabled}
          onClick={onSign}
          className="min-w-[120px]"
        >
          Sign IPA
        </Button>
        <Button
          variant="primary"
          busy={installBusy}
          busyLabel="Installing…"
          disabled={installDisabled}
          onClick={onInstall}
          className="min-w-[160px]"
        >
          Install Signed IPA
        </Button>
      </div>
    </section>
  );
}
