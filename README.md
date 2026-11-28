# Side Impactor

Browser-based IPA signing and installation. Pair an iOS device over WebUSB, sign with your Apple Developer account, and install — all from a single web page.

## Quick Start

```bash
bun install --ignore-scripts
bun run dev
```

Open `http://localhost:5173`.

## Project Structure

| Path | Purpose |
|---|---|
| `frontend/` | React + Tailwind SPA (Vite) |
| `backend/` | Cloudflare Workers Apple API proxy (CORS relay) |
| `dependencies/webmuxd/` | WebUSB usbmux/lockdown protocol library |
| `wasm/openssl/` | OpenSSL WASM (TLS + pair record generation) |
| `wasm/zsign-wasm/` | zsign WASM (IPA re-signing) |
| `scripts/` | WASM native build scripts (Rust + Emscripten) |

## Build

```bash
# WASM dist bundles (copies pre-built src→dist, no compiler needed)
bun run build:wasm:dist

# Frontend production build (runs wasm:dist automatically)
bun run build:frontend

# Full WASM recompile from source (requires Rust, Emscripten, precompiled OpenSSL)
bun run build:wasm
```

## Docker

```bash
bun run build:wasm:dist   # ensure WASM dists exist
docker build -t sideload-web .
docker run -p 3000:3000 sideload-web
```

## Cloudflare

`backend/` is an Apple API reverse proxy (Worker). It only forwards to an
allowlisted set of Apple hosts and adds the missing CORS headers, so the plain
static build can log in and sign too.

```bash
cd backend
bun run deploy   # needs CLOUDFLARE_API_TOKEN + CLOUDFLARE_ACCOUNT_ID
```

To enable Apple calls on GitHub Pages, add a repository **variable**
`APPLE_PROXY_BASE` = the deployed Worker origin
(`https://<worker>.<account>.workers.dev`); `deploy-pages.yml` bakes it into
the build. Without it the static site shows an explicit "proxy not configured"
error instead of an opaque CORS failure. See [backend/README.md](backend/README.md).

## Test

```bash
bun run test            # webmuxd unit tests
bun run test:frontend   # frontend vitest suite
```

## Deployment Modes

| Mode | Command | Apple API access | WebUSB install |
|---|---|---|---|
| Chrome extension (recommended) | `bun run build:extension` | yes — `host_permissions` bypass CORS | needs a Chrome tab with device permission |
| Static site + Worker proxy | `bun run build:frontend` with `VITE_APPLE_PROXY_BASE` | yes — relayed by `backend/` | yes |
| Static site, no proxy | `bun run build:frontend` | no — Apple endpoints send no CORS headers | yes, but signing cannot complete |

`backend/` is a stateless HTTPS reverse proxy: it forwards `/apple-api?url=...`
to `gsa.apple.com`, `idmsa.apple.com`, `developerservices2.apple.com` and
`*.itunes.apple.com`, adding CORS headers and rewriting cookies. In local dev
Vite proxies `/apple-api` to the Worker automatically. Free Apple IDs cap
provisioning profiles at 7 days — the UI tracks past signings and warns before
a build stops launching.

## Real-device verification checklist

Everything up to `Sign IPA` runs without a phone. To verify installation:

1. `bun run build:extension`, then load `frontend/dist` as an unpacked extension
   (chrome://extensions → Developer mode → Load unpacked).
2. Open the extension page in a tab; Chrome must support WebUSB (desktop only).
3. Connect the iPhone by cable, unlock it, and tap **Trust** when prompted.
4. **Connect Device** → pick the UDID → accept the pairing dialog on the phone.
5. Sign an `.ipa`, then **Install Signed IPA**. Watch the log panel; the
   provisioning-profile step needs a device UDID registered on your team.
6. On first launch of the installed app, trust the developer certificate in
   iOS Settings → General → VPN & Device Management.
7. The build stops launching after 7 days; sign and install again to renew.

## Credits

Projects referenced:
- [libimobiledevice](https://github.com/libimobiledevice/libimobiledevice)
- [webmuxd](https://github.com/hack-different/webmuxd)
- [zsign](https://github.com/nicehash/zsign)
- [AltStore](https://github.com/altstoreio/AltStore)
- [openssl-wasm](https://github.com/nicehash/openssl-wasm)
- [anisette-js](https://github.com/lbr77/anisette-js)
- [unicorn](https://github.com/lbr77/unicorn/tree/tci-emscripten)

Third-party license obligations are listed in [ATTRIBUTION.md](ATTRIBUTION.md).
The Apple GSA / developer-portal client in `frontend/src/apple-api/` is an
original implementation — no code is taken from unlicensed sources.

Friends helped with feedback:
- [@Lakr233](https://github.com/Lakr233)

