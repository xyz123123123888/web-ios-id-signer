# Third-Party Attribution

This project bundles or links against the following components. Each entry lists
the upstream project, the license it is distributed under, and how it is used
here.

| Component | License | Usage |
|---|---|---|
| [webmuxd](https://github.com/hack-different/webmuxd) | see upstream `LICENSE` | `dependencies/webmuxd/` — WebUSB usbmux / lockdown / AFC / installd client |
| [zsign](https://github.com/nicehash/zsign) | MIT | `wasm/zsign-wasm/` — in-browser Mach-O and IPA re-signing |
| [anisette-js](https://github.com/lbr77/anisette-js) | see upstream `LICENSE` | `@lbr77/anisette-js` — Apple anisette headers via WASM |
| [OpenSSL](https://www.openssl.org/) | Apache-2.0 | `wasm/openssl/` — TLS and certificate handling, compiled to WASM |
| [libimobiledevice](https://github.com/libimobiledevice/libimobiledevice) | LGPL-2.1 | protocol reference for the device-pairing implementation |
| React / Vite / Tailwind CSS | MIT | frontend toolchain |

## Notes on the Apple protocol layer

`frontend/src/apple-api/` (GSA SRP authentication, developer-portal client, XML
plist codec, CSR generation) is an original implementation written for this
project. It was **not** derived from any unlicensed source.

The historical `altsign.js` dependency — which shipped without a license and was
previously used for these calls — has been removed. `frontend/src/altsign-compat.ts`
keeps the old module surface as a thin adapter over `apple-api/` and
`@lbr77/zsign-wasm-resigner-wrapper` so the existing signing flow keeps working.

## Redistribution

If you redistribute a build, keep this file and the upstream license texts.
The zsign and OpenSSL WASM builds are compiled from their upstream sources by
`scripts/build-wasm-*.sh`.
