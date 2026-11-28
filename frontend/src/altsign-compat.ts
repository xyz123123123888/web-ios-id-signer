/**
 * Local replacement for the `altsign.js` module the signing flow was built on.
 *
 * Only the surface that `apple-signing.ts` consumes is provided:
 *   - `Fetch`     — transport with the historical (method, url, headers, body)
 *                   call style, backed by native `fetch` instead of libcurl.
 *   - `AppleAPI`  — the self-hosted developer portal client in `./apple-api`.
 *   - `signIPA`   — zsign-wasm (MIT) IPA resigner.
 *
 * Keeping this adapter means the flow, its 2FA patches and its tests keep
 * working without carrying an unlicensed dependency.
 */
import { AppleAPI as CoreAppleAPI } from './apple-api/portal';
import type { AppleFetcher, AnisetteData, AppID, Certificate, Device, Team } from './apple-api/types';

export type { AnisetteData, AppID, Certificate, Device, Team };

export interface DoFetchOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: BodyInit | null;
  redirect?: 'manual' | 'follow' | 'error';
}

type DoFetch = (url: string, options: DoFetchOptions) => Promise<Response>;

/** Native-fetch transport that satisfies both call styles in use. */
export class Fetch implements AppleFetcher {
  private readonly doFetch: DoFetch;

  constructor(_initLibcurl?: unknown, doFetch?: DoFetch) {
    this.doFetch = doFetch ?? ((url, options) => globalThis.fetch(url, options).then((r) => r));
  }

  fetch(url: string, options: DoFetchOptions = {}): Promise<Response> {
    return this.doFetch(url, options);
  }

  get(url: string, headers?: Record<string, string>): Promise<Response> {
    return this.doFetch(url, { method: 'GET', headers });
  }

  /**
   * Supports `request(url, options)` (AppleFetcher) and the legacy
   * `request(method, url, headers, body)` form used by the 2FA patches.
   */
  request(
    urlOrMethod: string,
    optionsOrUrl?: DoFetchOptions | string,
    headers?: Record<string, string>,
    body?: string,
  ): Promise<Response> {
    if (typeof optionsOrUrl === 'string') {
      return this.doFetch(optionsOrUrl, { method: urlOrMethod, headers, body });
    }
    return this.doFetch(urlOrMethod, optionsOrUrl ?? {});
  }
}

/** Portal client constructed from a transport (Fetch or AppleFetcher). */
export class AppleAPI extends CoreAppleAPI {
  constructor(transport: unknown) {
    super(transport as AppleFetcher);
  }
}

export interface SignIpaOptions {
  ipaData?: Uint8Array;
  ipaPath?: string;
  outputPath?: string;
  certificate: Uint8Array;
  privateKey: Uint8Array;
  provisioningProfile: Uint8Array;
  bundleID?: string;
  displayName?: string;
  adhoc?: boolean;
  forceSign?: boolean;
}

let resignerPromise: Promise<import('@lbr77/zsign-wasm-resigner-wrapper').ZsignResigner> | null = null;

/** zsign instantiation is expensive (embedded wasm), so keep one client. */
function getResigner() {
  if (!resignerPromise) {
    resignerPromise = import('@lbr77/zsign-wasm-resigner-wrapper').then((mod) => mod.createResigner());
  }
  return resignerPromise;
}

/** Resign an IPA in-browser with a certificate, key and provisioning profile. */
export async function signIPA(options: SignIpaOptions): Promise<{ data: Uint8Array }> {
  if (!options.ipaData) {
    throw new Error('signIPA requires ipaData in the browser build');
  }
  const resigner = await getResigner();
  const result = await resigner.signIpa(options.ipaData, {
    cert: options.certificate,
    pkey: options.privateKey,
    prov: options.provisioningProfile,
    bundleId: options.bundleID,
    displayName: options.displayName,
    adhoc: options.adhoc,
    forceSign: options.forceSign,
  });
  return { data: result.data };
}
