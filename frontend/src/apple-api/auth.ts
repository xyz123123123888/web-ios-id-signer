/**
 * Apple Grand Slam (GSA) authentication for the Apple Developer portal.
 *
 * Independent implementation for the browser-extension runtime (Web Crypto +
 * fetch transport). Protocol behavior, endpoints, field names and data
 * formats follow the reference implementation; no reference code text is
 * reused.
 */
import type {
  AnisetteData,
  AppleAPISession,
  AppleFetcher,
  TrustedPhoneNumber,
  TwoFactorHandler,
} from './types';
import { GsaSrpClient } from './srp';
import { createAppTokensChecksum, decryptApptokens, decryptSpd } from './crypto';
import { encodePlist, parsePlist } from './plist';

/** Thrown when Apple demands another full SRP exchange after 2FA at the
 *  apptokens stage — callers must restart the whole login with fresh anisette. */
export const REAUTH_SENTINEL = '__IOS_ID_SIGNER_NEEDS_FULL_REAUTH__';

const GSA_SERVICE_URL = 'https://gsa.apple.com/grandslam/GsService2';
const GSA_TRUSTED_DEVICE_URL = 'https://gsa.apple.com/auth/verify/trusteddevice';
const GSA_SECURITY_CODE_URL = 'https://gsa.apple.com/auth/verify/securitycode';
const GSA_PHONE_URL = 'https://gsa.apple.com/auth/verify/phone';
const GSA_PHONE_CODE_URL = 'https://gsa.apple.com/auth/verify/phone/securitycode';
const VIEW_DEVELOPER_URL = 'https://idmsa.apple.com/authenticate/viewDeveloper';
const GSA_USER_AGENT = 'akd/1.0 CFNetwork/978.0.7 Darwin/18.7.0';
const XCODE_APP_TOKEN_APP = 'com.apple.gs.xcode.auth';

/** Sentinel submitted by the UI when the user dismisses the 2FA dialog. */
const DEVICE_CODE_CANCELLED = '__CANCELLED__';

/** ISO-8601 timestamp without milliseconds, e.g. `2026-01-02T03:04:05Z`. */
export function formatDate(d: Date): string {
  return d.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/**
 * Headers shared by every Apple Developer portal / idmsa request:
 * Xcode identity plus the anisette machine-attestation headers.
 */
export function buildSessionHeaders(
  session: { dsid: string; authToken: string },
  anisette: AnisetteData,
): Record<string, string> {
  return {
    'Content-Type': 'text/x-xml-plist',
    'User-Agent': 'Xcode',
    Accept: 'text/x-xml-plist',
    'Accept-Language': 'en-us',
    'X-Apple-App-Info': 'com.apple.gs.xcode.auth',
    'X-Xcode-Version': '11.2 (11B41)',
    'X-Apple-I-Identity-Id': session.dsid,
    'X-Apple-GS-Token': session.authToken,
    'X-Apple-I-MD-M': anisette.machineID,
    'X-Apple-I-MD': anisette.oneTimePassword,
    'X-Apple-I-MD-LU': anisette.localUserID,
    'X-Apple-I-MD-RINFO': String(anisette.routingInfo),
    'X-Mme-Device-Id': anisette.deviceUniqueIdentifier,
    'X-MMe-Client-Info': anisette.deviceDescription,
    'X-Apple-I-Client-Time': formatDate(anisette.date),
    'X-Apple-Locale': anisette.locale,
    'X-Apple-I-Locale': anisette.locale,
    'X-Apple-I-TimeZone': anisette.timeZone,
  };
}

/** Decode base64 (as produced by the plist `<data>` elements) to bytes. */
function base64ToBytes(text: string): Uint8Array {
  const binary = atob(text.replace(/\s+/g, ''));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** Coerce a parsed plist value (base64 string / raw bytes) to a Uint8Array. */
function toBytes(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (Array.isArray(value)) return Uint8Array.from(value as number[]);
  if (typeof value === 'string' && value.length > 0) return base64ToBytes(value);
  throw new Error('Expected byte payload in server response');
}

/** Fetch a fresh anisette OTP for the post-2FA re-authentication round. */
async function freshAnisette(): Promise<AnisetteData> {
  const { getAnisetteData } = await import('../anisette-service');
  return getAnisetteData();
}

/** Read the `ec` field from a JSON or XML-plist verification response. */
function readErrorCode(text: string): number | undefined {
  const trimmed = text.trim();
  let parsed: Record<string, unknown> | null = null;
  if (trimmed.startsWith('{')) {
    try {
      parsed = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      parsed = null;
    }
  } else if (trimmed.startsWith('<')) {
    const result = parsePlist(trimmed) as Record<string, unknown> | null;
    parsed = result && typeof result === 'object' ? result : null;
  }
  if (!parsed) return undefined;
  let ec = parsed['ec'];
  if (ec === undefined) {
    const status = parsed['Status'];
    if (status && typeof status === 'object') ec = (status as Record<string, unknown>)['ec'];
  }
  return ec === undefined ? undefined : Number(ec);
}

/** Interpret a verification response: `ec` when present, else HTTP status. */
function verificationSucceeded(text: string, responseOk: boolean): boolean {
  const ec = readErrorCode(text);
  return ec === undefined ? responseOk : ec === 0;
}

/** Parse the trusted-phone list out of the trusteddevice response body. */
function parseTrustedPhones(text: string): TrustedPhoneNumber[] {
  const mapPhone = (raw: unknown): TrustedPhoneNumber => {
    const dict = (raw ?? {}) as Record<string, unknown>;
    return {
      id: typeof dict['id'] === 'number' ? dict['id'] : Number(dict['id'] ?? 0),
      numberWithDialCode: typeof dict['numberWithDialCode'] === 'string' ? dict['numberWithDialCode'] : '',
      obfuscatedNumber: typeof dict['obfuscatedNumber'] === 'string' ? dict['obfuscatedNumber'] : '',
      pushMode: typeof dict['pushMode'] === 'string' ? dict['pushMode'] : 'sms',
    };
  };
  const fromContainer = (container: Record<string, unknown>): TrustedPhoneNumber[] => {
    const phones = container['trustedPhoneNumbers'];
    return Array.isArray(phones) ? phones.map(mapPhone) : [];
  };

  const trimmed = text.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const phones = fromContainer(parsed as Record<string, unknown>);
        if (phones.length > 0) return phones;
      }
    } catch {
      /* fall through to the HTML / plist paths */
    }
  }

  // Apple's auth page embeds the data in a boot_args JSON script tag.
  const bootArgs = trimmed.match(/<script[^>]+class="boot_args"[^>]*>([\s\S]*?)<\/script>/i);
  if (bootArgs) {
    try {
      const boot = JSON.parse(bootArgs[1]) as Record<string, unknown>;
      const direct = boot['direct'] as Record<string, unknown> | undefined;
      const trusted = direct?.['trustedDeviceVerification'] as Record<string, unknown> | undefined;
      const phoneVerification = trusted?.['phoneNumberVerification'] as Record<string, unknown> | undefined;
      if (phoneVerification) {
        const phones = fromContainer(phoneVerification);
        if (phones.length > 0) return phones;
      }
    } catch {
      /* fall through to the plist path */
    }
  }

  if (trimmed.startsWith('<?xml') || trimmed.startsWith('<plist')) {
    const parsed = parsePlist(trimmed) as Record<string, unknown> | null;
    if (parsed && typeof parsed === 'object') return fromContainer(parsed);
  }
  return [];
}

/**
 * Apple Grand Slam authentication client (SRP-6a → spd → 2FA → apptokens).
 *
 * `handleTwoFactor`, `sendAuthRequest`, `authenticate` and `formatDate` are
 * public so integration layers can wrap them at runtime.
 */
export class AppleAuth {
  private readonly fetcher: AppleFetcher;
  /** Set once the SRP-complete-stage 2FA prompt has been answered. */
  private twoFactorAtCompleteDone = false;
  /** Set once the apptokens-stage 2FA prompt has been answered. */
  private apptokensTwoFactorDone = false;

  constructor(fetcher: AppleFetcher) {
    this.fetcher = fetcher;
  }

  /**
   * Full login chain: GSA init → SRP complete → spd decrypt → 2FA gate →
   * apptokens → viewDeveloper validation → session.
   */
  async authenticate(
    appleID: string,
    password: string,
    anisetteData: AnisetteData,
    verificationHandler?: TwoFactorHandler,
  ): Promise<{ session: AppleAPISession }> {
    const clientDictionary = this.buildClientDictionary(anisetteData);

    // --- Step 1: SRP init (salt/iterations arrive with the challenge, so the
    // client — and therefore A — can only be created afterwards). ---
    const initResponse = await this.sendAuthRequest(
      {
        o: 'init',
        u: appleID,
        ps: ['s2k', 's2k_fo'],
        cpd: clientDictionary,
        protocolVersion: 2,
        ct: 'challenge',
        sp: 'SRP',
        c: clientDictionary,
        UserIdentifier: appleID,
      },
      anisetteData,
    );

    const cookie = typeof initResponse['c'] === 'string' ? initResponse['c'] : '';
    const iterations = Number(initResponse['i'] ?? 0);
    if (!cookie || !initResponse['s'] || iterations <= 0 || !initResponse['B']) {
      throw new Error('Invalid server response: missing challenge parameters');
    }
    const salt = toBytes(initResponse['s']);
    const serverPublic = toBytes(initResponse['B']);
    const sp = typeof initResponse['sp'] === 'string' ? initResponse['sp'] : '';

    // --- Step 2: SRP complete — A travels here because the client could not
    // exist before the init response supplied salt and iterations. ---
    const client = new GsaSrpClient(appleID, password, salt, iterations, sp === 's2k');
    const A = client.start();
    const { M1 } = await client.complete({ B: serverPublic, s: salt });

    const completeResponse = await this.sendAuthRequest(
      {
        o: 'complete',
        u: appleID,
        cpd: clientDictionary,
        c: cookie,
        M1,
        A2k: A,
        ct: A,
      },
      anisetteData,
    );

    const serverProof = toBytes(completeResponse['M2']);
    if (serverProof.length === 0) throw new Error('Invalid server response: missing M2');
    if (!client.verifyM2(serverProof)) throw new Error('SRP server proof verification failed');
    const sessionKey = client.sessionKey;

    // --- Step 3: decrypt the spd payload (adsid / tokens / keys). ---
    if (!completeResponse['spd']) throw new Error('Invalid server response: missing spd');
    const decryptedSpd = await decryptSpd(toBytes(completeResponse['spd']), sessionKey);
    const spdPlist = parsePlist(new TextDecoder().decode(decryptedSpd)) as Record<string, unknown> | null;
    if (!spdPlist || typeof spdPlist !== 'object') {
      throw new Error('Failed to parse decrypted spd plist');
    }
    const adsid = String(spdPlist['adsid'] ?? '');
    const idmsToken = String(spdPlist['GsIdmsToken'] ?? '');
    if (!adsid || !idmsToken) {
      throw new Error('Invalid server response: missing adsid or idmsToken');
    }

    // --- Step 4: 2FA gate signalled by the complete response. ---
    const status = completeResponse['Status'] as Record<string, unknown> | undefined;
    let au = status?.['au'];
    if (au === 'secondaryAuth') au = 'trustedDeviceSecondaryAuth';
    if (au === 'trustedDeviceSecondaryAuth') {
      if (!verificationHandler) {
        throw new Error('Two-factor authentication required but no verification handler provided');
      }
      if (this.twoFactorAtCompleteDone) {
        throw new Error('Two-factor verification was required again after completing it — please sign in again.');
      }
      const success = await this.handleTwoFactor(adsid, idmsToken, anisetteData, verificationHandler);
      if (!success) throw new Error('Two-factor authentication failed');
      // Apple invalidates the OTP used so far; restart the whole exchange
      // with a fresh one (the reference retries authenticate() the same way).
      this.twoFactorAtCompleteDone = true;
      let nextAnisette = anisetteData;
      try {
        nextAnisette = await freshAnisette();
      } catch {
        /* keep the original anisette if a refresh is unavailable */
      }
      return this.authenticate(appleID, password, nextAnisette, verificationHandler);
    }

    // --- Step 5: apptokens → encrypted Xcode auth token. ---
    if (!spdPlist['sk'] || !spdPlist['c']) {
      throw new Error('Invalid server response: missing sk or c');
    }
    const sk = toBytes(spdPlist['sk']);
    const tokenCookie = toBytes(spdPlist['c']);
    const apps = [XCODE_APP_TOKEN_APP];
    const checksum = await createAppTokensChecksum(sk, adsid, apps);

    let apptokensResponse: Record<string, unknown>;
    try {
      apptokensResponse = await this.sendAuthRequest(
        {
          o: 'apptokens',
          u: adsid,
          app: apps,
          c: tokenCookie,
          t: idmsToken,
          checksum,
          cpd: clientDictionary,
        },
        anisetteData,
      );
    } catch (error) {
      // Apple's newer-style 2FA signal at this stage: ec = -22421.
      const message = error instanceof Error ? error.message : String(error);
      if (!message.includes('(-22421)')) throw error;
      apptokensResponse = {};
    }

    if (Object.keys(apptokensResponse).length === 0) {
      // Empty apptokens response: 2FA is required at this stage. After it
      // completes Apple invalidates the SRP session — signal a full re-login.
      if (this.apptokensTwoFactorDone) {
        throw new Error('Authentication failed after two-factor verification. Please sign in again.');
      }
      if (!verificationHandler) {
        throw new Error('Two-factor authentication required but no verification handler provided');
      }
      const success = await this.handleTwoFactor(adsid, idmsToken, anisetteData, verificationHandler);
      if (!success) {
        throw new Error('Two-factor authentication was cancelled. Please sign in again.');
      }
      this.apptokensTwoFactorDone = true;
      throw new Error(REAUTH_SENTINEL);
    }

    if (!apptokensResponse['et']) throw new Error('Invalid server response: missing et');
    const encryptedToken = toBytes(apptokensResponse['et']);
    const tokenBytes = await decryptApptokens(encryptedToken, sk);
    const tokenPlist = parsePlist(new TextDecoder().decode(tokenBytes)) as Record<string, unknown> | null;
    const tokenDict = tokenPlist?.['t'];
    const appDict =
      tokenDict && typeof tokenDict === 'object'
        ? (tokenDict as Record<string, unknown>)[XCODE_APP_TOKEN_APP]
        : undefined;
    const authToken =
      appDict && typeof appDict === 'object' ? String((appDict as Record<string, unknown>)['token'] ?? '') : '';
    if (!authToken) throw new Error('Failed to extract auth token');

    // --- Step 6: validate the session against idmsa viewDeveloper. ---
    const session = await this.viewDeveloper({ dsid: adsid, authToken, anisetteData });
    return { session };
  }

  /**
   * Drive the 2FA dialog: push a code to trusted devices, list trusted phone
   * numbers for SMS fallback, then wait for the dialog to submit a code.
   * Resolves true once a device/SMS code verifies; `__CANCELLED__` rejects
   * with `Error('2FA cancelled')`.
   */
  async handleTwoFactor(
    dsid: string,
    idmsToken: string,
    anisetteData: AnisetteData,
    verificationHandler?: TwoFactorHandler,
  ): Promise<boolean> {
    if (!verificationHandler) return false;
    try {
      const baseHeaders: Record<string, string> = {
        'Content-Type': 'text/x-xml-plist',
        'User-Agent': 'Xcode',
        Accept: 'text/x-xml-plist',
        'Accept-Language': 'en-us',
        'X-Apple-App-Info': 'com.apple.gs.xcode.auth',
        'X-Xcode-Version': '11.2 (11B41)',
        'X-Apple-Identity-Token': btoa(`${dsid}:${idmsToken}`),
        'X-Apple-I-MD-M': anisetteData.machineID,
        'X-Apple-I-MD': anisetteData.oneTimePassword,
        'X-Apple-I-MD-LU': anisetteData.localUserID,
        'X-Apple-I-MD-RINFO': String(anisetteData.routingInfo),
        'X-Mme-Device-Id': anisetteData.deviceUniqueIdentifier,
        'X-MMe-Client-Info': anisetteData.deviceDescription,
        'X-Apple-I-Client-Time': formatDate(anisetteData.date),
        'X-Apple-Locale': anisetteData.locale,
        'X-Apple-I-TimeZone': anisetteData.timeZone,
      };
      const jsonHeaders: Record<string, string> = {
        ...baseHeaders,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      };

      // Trigger the push to trusted devices and collect the phone list
      // (the phone list is best-effort — the push already went out).
      let trustedPhoneNumbers: TrustedPhoneNumber[] = [];
      try {
        const resp = await this.fetcher.get(GSA_TRUSTED_DEVICE_URL, baseHeaders);
        trustedPhoneNumbers = parseTrustedPhones(await resp.text());
      } catch {
        /* non-fatal: continue with an empty phone list */
      }

      return await new Promise<boolean>((resolve, reject) => {
        // Sync per the TwoFactorContext contract: settles the outer promise.
        const submitDeviceCode = (code: string): void => {
          const trimmed = code.trim();
          if (trimmed === DEVICE_CODE_CANCELLED) {
            reject(new Error('2FA cancelled'));
            return;
          }
          if (!trimmed) {
            resolve(false);
            return;
          }
          void (async () => {
            try {
              const resp = await this.fetcher.request(GSA_SECURITY_CODE_URL, {
                method: 'POST',
                headers: jsonHeaders,
                body: JSON.stringify({ securityCode: { code: trimmed } }),
              });
              resolve(verificationSucceeded(await resp.text(), resp.ok));
            } catch {
              resolve(false);
            }
          })();
        };

        const requestSms = async (phoneId: number): Promise<void> => {
          const resp = await this.fetcher.request(GSA_PHONE_URL, {
            method: 'PUT',
            headers: jsonHeaders,
            body: JSON.stringify({ phoneNumber: { id: phoneId }, mode: 'sms' }),
          });
          const text = await resp.text();
          if (!verificationSucceeded(text, resp.ok)) {
            throw new Error(`Failed to send SMS (${text.slice(0, 100)})`);
          }
        };

        const submitSmsCode = async (phoneId: number, code: string): Promise<void> => {
          const resp = await this.fetcher.request(GSA_PHONE_CODE_URL, {
            method: 'POST',
            headers: jsonHeaders,
            body: JSON.stringify({
              phoneNumber: { id: phoneId },
              securityCode: { code: code.trim() },
              mode: 'sms',
            }),
          });
          const text = await resp.text();
          if (!verificationSucceeded(text, resp.ok)) {
            throw new Error('SMS verification failed');
          }
          resolve(true);
        };

        try {
          verificationHandler({ submitDeviceCode, trustedPhoneNumbers, requestSms, submitSmsCode });
        } catch {
          resolve(false);
        }
      });
    } catch (error) {
      // Surface the user's explicit cancellation; treat anything else as a
      // failed verification (matches the reference behaviour).
      if (error instanceof Error && error.message === '2FA cancelled') throw error;
      return false;
    }
  }

  /**
   * POST a request to GSA as an XML plist and return the unwrapped
   * `Response` dict. Status `ec != 0` throws with the `(-22421)`-style
   * message format the integration layer keys off.
   */
  async sendAuthRequest(
    params: Record<string, unknown>,
    anisetteData: AnisetteData,
  ): Promise<Record<string, unknown>> {
    const body = encodePlist({ Header: { Version: '1.0.1' }, Request: params });
    const headers: Record<string, string> = {
      'Content-Type': 'text/x-xml-plist',
      'X-MMe-Client-Info': anisetteData.deviceDescription,
      Accept: '*/*',
      'User-Agent': GSA_USER_AGENT,
    };
    const resp = await this.fetcher.request(GSA_SERVICE_URL, { method: 'POST', headers, body });
    const text = (await resp.text()).trim();
    // Empty bodies are a legitimate signal (legacy 2FA gate) — return {}.
    if (!text) return {};

    const parsed = parsePlist(text) as Record<string, unknown> | null;
    const rawResponse =
      parsed && typeof parsed === 'object' && parsed['Response'] && typeof parsed['Response'] === 'object'
        ? (parsed['Response'] as Record<string, unknown>)
        : {};
    const status = rawResponse['Status'];
    if (status && typeof status === 'object') {
      const statusDict = status as Record<string, unknown>;
      // Apple uses both spellings for the "secondary auth required" signal.
      if (statusDict['au'] === 'secondaryAuth') statusDict['au'] = 'trustedDeviceSecondaryAuth';
      const ec = Number(statusDict['ec'] ?? 0);
      if (ec !== 0) {
        const em = String(statusDict['em'] ?? '');
        const operation = typeof params['o'] === 'string' ? ` during ${params['o']}` : '';
        throw new Error(`Authentication failed${operation}: ${em} (${ec})`);
      }
    }
    return rawResponse;
  }

  /** Instance-level formatDate (integration layers call `auth.formatDate`). */
  formatDate(date: Date): string {
    return formatDate(date);
  }

  /** The client dictionary (`cpd`) carried by every GSA request. */
  private buildClientDictionary(anisette: AnisetteData): Record<string, unknown> {
    return {
      bootstrap: true,
      icscrec: true,
      loc: anisette.locale,
      pbe: false,
      prkgen: true,
      svct: 'iCloud',
      'X-Apple-I-Client-Time': formatDate(anisette.date),
      'X-Apple-Locale': anisette.locale,
      'X-Apple-I-TimeZone': anisette.timeZone,
      'X-Apple-I-MD': anisette.oneTimePassword,
      'X-Apple-I-MD-LU': anisette.localUserID,
      'X-Apple-I-MD-M': anisette.machineID,
      'X-Apple-I-MD-RINFO': anisette.routingInfo,
      'X-Mme-Device-Id': anisette.deviceUniqueIdentifier,
      'X-Apple-I-SRL-NO': anisette.deviceSerialNumber,
    };
  }

  /** Validate the freshly minted GS token; returns the session unchanged. */
  private async viewDeveloper(session: AppleAPISession): Promise<AppleAPISession> {
    const resp = await this.fetcher.get(
      VIEW_DEVELOPER_URL,
      buildSessionHeaders(session, session.anisetteData),
    );
    if (!resp.ok) {
      const text = await resp.text().catch(() => '');
      throw new Error(`viewDeveloper failed (${resp.status}): ${text.slice(0, 200)}`);
    }
    return session;
  }
}
