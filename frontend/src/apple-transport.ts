/**
 * Transport for Apple endpoints, chosen per runtime.
 *
 * - Packaged MV3 extension: `host_permissions` bypass CORS, so we call Apple
 *   directly.
 * - Plain web (GitHub Pages, Docker/nginx): Apple sends no CORS headers, so
 *   every request is relayed through the `backend/` Worker
 *   (`/apple-api?url=...`).
 *
 * In dev the Vite server proxies `/apple-api` to the local Worker on :8787,
 * so the same relative path works without configuration.
 */

const PROXY_PATH = '/apple-api';

function chromeRuntimeId(): string | undefined {
  const runtime = (globalThis as { chrome?: { runtime?: { id?: unknown } } }).chrome?.runtime;
  return typeof runtime?.id === 'string' && runtime.id.length > 0 ? runtime.id : undefined;
}

/** True when this page runs inside the packaged Chrome extension. */
export function isExtensionRuntime(): boolean {
  return chromeRuntimeId() !== undefined;
}

function proxyBase(): string {
  const base = import.meta.env.VITE_APPLE_PROXY_BASE;
  return typeof base === 'string' ? base.trim().replace(/\/+$/, '') : '';
}

/** Map an Apple URL onto the transport this runtime can actually use. */
export function resolveAppleUrl(url: string): string {
  if (isExtensionRuntime()) return url;

  const base = proxyBase();
  if (!base && !import.meta.env.DEV) {
    throw new Error(
      'Apple API proxy is not configured for this deployment. ' +
        'Use the Chrome extension build, or set VITE_APPLE_PROXY_BASE to the Worker origin.',
    );
  }
  return `${base}${PROXY_PATH}?url=${encodeURIComponent(url)}`;
}

/** Drop-in replacement for `fetch` against Apple endpoints. */
export async function appleFetch(url: string, init: RequestInit = {}): Promise<Response> {
  return fetch(resolveAppleUrl(url), { credentials: 'include', ...init });
}
