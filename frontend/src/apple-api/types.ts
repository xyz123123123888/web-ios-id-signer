/** Anisette machine-attestation headers (X-Apple-I-MD*). */
export interface AnisetteData {
  date: Date;
  locale: string;
  timeZone: string;
  oneTimePassword: string;
  machineID: string;
  routingInfo: number;
  deviceUniqueIdentifier: string;
  deviceDescription: string;
  deviceSerialNumber: string;
  localUserID: string;
}

/** Session produced by GSA authentication and consumed by portal calls. */
export interface AppleAPISession {
  dsid: string;
  authToken: string;
  anisetteData: AnisetteData;
}

export interface Account {
  identifier: string;
  name: string;
  email: string;
}

export interface Team {
  identifier: string;
  name: string;
  type: TeamType;
  account: Account;
}
export type TeamType = 'Free' | 'Individual' | 'Organization';

export interface Device {
  identifier: string;
  name: string;
  model: string;
  status: DeviceStatus;
}
export type DeviceStatus = 'Enabled' | 'Disabled';

export interface Certificate {
  identifier: string;
  machineName: string;
  privateKey?: Uint8Array;
  /** DER-encoded X.509 certificate (what zsign consumes as `cert`). */
  publicKey: Uint8Array;
}

export interface AppID {
  identifier: string;
  name: string;
  bundleIdentifier: string;
  features: Record<string, unknown>;
}

export interface AppGroup {
  identifier: string;
  name: string;
  groupIdentifier: string;
}

export interface ProvisioningProfile {
  identifier: string;
  name: string;
  data: Uint8Array;
  expires: Date;
}

/** Transport abstraction: native-fetch based in the extension build. */
export interface AppleFetcher {
  get(url: string, headers?: Record<string, string>): Promise<Response>;
  request(
    url: string,
    options?: {
      method?: string;
      headers?: Record<string, string>;
      body?: BodyInit | null;
      redirect?: 'manual' | 'follow' | 'error';
    },
  ): Promise<Response>;
}

/** Trusted phone number for SMS fallback during 2FA. */
export interface TrustedPhoneNumber {
  id: number;
  numberWithDialCode: string;
  obfuscatedNumber: string;
  pushMode: string;
}

/**
 * Drives the 2FA dialog. `submitDeviceCode` resolves the outer authenticate()
 * promise; SMS methods are awaited by the dialog before submitting.
 */
export interface TwoFactorContext {
  /** Submit a 6-digit code that was pushed to a trusted device. */
  submitDeviceCode: (code: string) => void;
  /** Available trusted phone numbers for SMS fallback. Empty when none. */
  trustedPhoneNumbers: TrustedPhoneNumber[];
  /** Request an SMS be sent to the given phone id, then call submitSmsCode. */
  requestSms: (phoneId: number) => Promise<void>;
  /** Submit the code received via SMS for the given phone id. */
  submitSmsCode: (phoneId: number, code: string) => Promise<void>;
}

export type TwoFactorHandler = (ctx: TwoFactorContext) => void;
