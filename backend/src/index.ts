/**
 * Apple API HTTPS reverse proxy on Cloudflare Workers.
 *
 * The static GitHub Pages build cannot call Apple directly: gsa.apple.com and
 * developerservices2.apple.com do not send CORS headers. This Worker exposes a
 * single `/apple-api?url=<absolute-url>` endpoint that forwards a request to a
 * hostname on the Apple allowlist and adds the CORS headers the browser needs.
 *
 * The packaged Chrome extension does not need this relay (host_permissions
 * bypass CORS); it is only used by the plain-web build and local development.
 */

const PROXY_PATH = '/apple-api';

/**
 * Apple hosts the signer talks to:
 *  - gsa.apple.com: Grand Slam auth + anisette provisioning
 *  - idmsa.apple.com: viewDeveloper session validation
 *  - developerservices2.apple.com: QH65B2 plists + services/v1 JSON:API
 *  - *.itunes.apple.com: init/buy endpoints the portal references
 */
const ALLOWED_HOSTS: RegExp[] = [
  /^gsa\.apple\.com$/i,
  /^idmsa\.apple\.com$/i,
  /^developerservices2\.apple\.com$/i,
  /^[a-z0-9-]+\.itunes\.apple\.com$/i,
];

/** Hop-by-hop / browser-controlled headers that must not reach Apple. */
const REQUEST_HEADER_BLOCKLIST = new Set([
  'host',
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'content-length',
  'origin',
  'referer',
  'sec-fetch-dest',
  'sec-fetch-mode',
  'sec-fetch-site',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'x-real-ip',
  'cf-connecting-ip',
  'cf-ipcountry',
  'cf-ray',
  'cf-visitor',
  'accept-encoding',
]);

/** Response headers that describe Apple's origin, not the proxy's. */
const RESPONSE_HEADER_BLOCKLIST = new Set([
  'connection',
  'keep-alive',
  'transfer-encoding',
  'content-length',
  'content-encoding',
  'set-cookie',
  'access-control-allow-origin',
  'access-control-allow-credentials',
  'access-control-allow-methods',
  'access-control-allow-headers',
  'access-control-expose-headers',
  'access-control-max-age',
  'strict-transport-security',
  'content-security-policy',
  'content-security-policy-report-only',
]);

function isAllowedHost(hostname: string): boolean {
  return ALLOWED_HOSTS.some((pattern) => pattern.test(hostname));
}

function corsHeaders(request: Request): Headers {
  const headers = new Headers();
  // Echo the caller origin so `credentials: include` keeps working; a literal
  // `*` would be rejected by the browser for credentialed requests.
  const origin = request.headers.get('Origin');
  headers.set('Access-Control-Allow-Origin', origin ?? '*');
  if (origin) headers.set('Vary', 'Origin');
  headers.set('Access-Control-Allow-Credentials', 'true');
  headers.set('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  headers.set(
    'Access-Control-Allow-Headers',
    request.headers.get('Access-Control-Request-Headers') ??
      'Content-Type, Accept, Accept-Language, User-Agent, X-Requested-With',
  );
  headers.set('Access-Control-Max-Age', '600');
  return headers;
}

function json(status: number, body: unknown, request?: Request): Response {
  const headers = new Headers({
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  if (request) {
    corsHeaders(request).forEach((value, key) => headers.set(key, value));
  }
  return new Response(JSON.stringify(body), { status, headers });
}

/**
 * Keep Apple's cookie semantics but move the cookie onto the proxy origin:
 * drop `Domain`, normalize `Path`, mark `SameSite=None; Secure` so the browser
 * stores and replays it from a cross-site page.
 */
function rewriteSetCookie(cookie: string): string {
  const [pair, ...attributes] = cookie.split(';').map((part) => part.trim()).filter(Boolean);
  const kept = attributes.filter((attribute) => {
    const lower = attribute.toLowerCase();
    return !lower.startsWith('domain=') && !lower.startsWith('samesite=');
  });
  if (!kept.some((attribute) => attribute.toLowerCase().startsWith('path='))) kept.push('Path=/');
  if (!kept.some((attribute) => attribute.toLowerCase() === 'secure')) kept.push('Secure');
  kept.push('SameSite=None');
  return [pair, ...kept].join('; ');
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function handleProxy(request: Request, url: URL): Promise<Response> {
  const rawTarget = url.searchParams.get('url');
  if (!rawTarget) {
    return json(400, { ok: false, error: 'Missing "url" query parameter' }, request);
  }

  let target: URL;
  try {
    target = new URL(rawTarget);
  } catch {
    return json(400, { ok: false, error: 'Malformed "url" query parameter' }, request);
  }
  if (target.protocol !== 'https:' || !isAllowedHost(target.hostname)) {
    return json(403, { ok: false, error: `Host not allowed: ${target.hostname}` }, request);
  }

  const method = request.method.toUpperCase();
  const headers = new Headers();
  request.headers.forEach((value, key) => {
    if (!REQUEST_HEADER_BLOCKLIST.has(key.toLowerCase())) headers.set(key, value);
  });
  // Ask for an identity body: the Worker streams it through and strips
  // content-length/content-encoding, which only works for an uncompressed body.
  headers.set('Accept-Encoding', 'identity');

  const init: RequestInit = { method, headers, redirect: 'manual' };
  if (method !== 'GET' && method !== 'HEAD' && request.body) init.body = request.body;

  let upstream: Response;
  try {
    upstream = await fetch(target.toString(), init);
  } catch (error) {
    return json(502, { ok: false, error: `Upstream request failed: ${errorMessage(error)}` }, request);
  }

  const responseHeaders = new Headers();
  upstream.headers.forEach((value, key) => {
    if (!RESPONSE_HEADER_BLOCKLIST.has(key.toLowerCase())) responseHeaders.set(key, value);
  });
  for (const cookie of upstream.headers.getSetCookie()) {
    responseHeaders.append('Set-Cookie', rewriteSetCookie(cookie));
  }
  corsHeaders(request).forEach((value, key) => responseHeaders.set(key, value));

  const noBody = method === 'HEAD' || upstream.status === 204 || upstream.status === 304;
  return new Response(noBody ? null : upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: responseHeaders,
  });
}

export default {
  async fetch(request, env): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === '/' || url.pathname === '/healthz') {
      return json(200, {
        ok: true,
        service: 'apple-api-proxy',
        allowedHosts: ['gsa.apple.com', 'idmsa.apple.com', 'developerservices2.apple.com', '*.itunes.apple.com'],
        now: new Date().toISOString(),
      });
    }

    if (url.pathname === PROXY_PATH) {
      if (request.method === 'OPTIONS') {
        return new Response(null, { status: 204, headers: corsHeaders(request) });
      }
      return await handleProxy(request, url);
    }

    // Everything else is the static SPA (GitHub Pages parity / all-in-one
    // deployments through the Worker).
    return await env.ASSETS.fetch(request);
  },
} satisfies ExportedHandler<Env>;
