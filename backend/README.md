# Apple API proxy (Cloudflare Workers)

The packaged Chrome extension calls Apple directly: MV3 `host_permissions`
bypass CORS. A plain static deployment (GitHub Pages, `bun run preview`,
nginx) cannot — Apple's endpoints send no `Access-Control-Allow-Origin`, so
every login request fails in the browser.

This Worker is the HTTP reverse proxy that fills that gap. It is stateless and
only forwards to a fixed Apple hostname allowlist.

## Endpoints

- `GET /healthz` — health check and allowlist summary
- `ANY /apple-api?url=<absolute-url>` — proxy a single request

Allowed targets (HTTPS only):

| Host | Used for |
| --- | --- |
| `gsa.apple.com` | Grand Slam auth, anisette provisioning |
| `idmsa.apple.com` | `viewDeveloper` session validation |
| `developerservices2.apple.com` | QH65B2 plists, services/v1 JSON:API |
| `*.itunes.apple.com` | init/buy endpoints referenced by the portal |

Everything else (including the SPA static assets, when built into the Worker)
is served from `../frontend/dist` through the `ASSETS` binding.

## How the frontend uses it

`frontend/src/apple-transport.ts` picks a transport per runtime:

- inside the extension (`chrome.runtime.id` present) → direct `fetch`
- otherwise → `${VITE_APPLE_PROXY_BASE}/apple-api?url=...`

`VITE_APPLE_PROXY_BASE` is baked at build time. Leave it empty in local dev —
Vite proxies `/apple-api` to `http://localhost:8787` (see
`frontend/vite.config.ts`).

For GitHub Pages, set a repository **variable** (not secret)
`APPLE_PROXY_BASE` to the deployed Worker origin, e.g.
`https://apple-api-proxy.<account-subdomain>.workers.dev`, and make sure
`deploy-pages.yml` forwards it to the build (it already does). Without the
variable the static site shows an explicit error instead of a silent CORS
failure.

## Setup

```bash
bun install
cd backend
bun run types
bun run check    # builds frontend, then a wrangler dry-run deploy
```

## Local dev

```bash
cd backend
bun run dev
```

Serves on `http://127.0.0.1:8787`; pair it with `bun run dev` in `frontend/`
or run the root `bun run dev` which starts both.

## Deploy

```bash
cd backend
bun run deploy
```

Pushes to `main` deploy automatically through
`.github/workflows/deploy-workers.yml`. Configure these repository secrets:

- `CLOUDFLARE_API_TOKEN`: token with `Workers Scripts: Edit`
- `CLOUDFLARE_ACCOUNT_ID`: target account ID

Without them the deploy step is skipped, not failed.

## Notes

- The proxy forwards Apple's `Set-Cookie` headers after stripping `Domain` and
  forcing `SameSite=None; Secure`, so cross-site fetches can replay them.
  The current login flow keeps session state in headers, so cookies are only a
  compatibility fallback.
- Responses are streamed and Apple's `content-length` / `content-encoding` are
  removed because the Worker requests an identity-encoded body.
- Anyone who can reach the Worker can relay requests to Apple. Keep the
  allowlist tight (it is), and use Cloudflare rate limiting / WAF rules if the
  deployment is public and abuse becomes a problem.
