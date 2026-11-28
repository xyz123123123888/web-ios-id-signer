import type { HttpClient } from '@lbr77/anisette-js';

/**
 * Anisette provisioning talks to Apple's AOSKit endpoints. In the extension
 * those hosts are covered by host_permissions, so a plain `fetch` is enough —
 * no libcurl/WISP bridge required.
 */
export class FetchHttpClient implements HttpClient {
  async get(url: string, headers: Record<string, string>): Promise<Uint8Array> {
    const response = await fetch(url, { method: 'GET', headers });
    if (!response.ok) {
      throw new Error(`HTTP GET ${url} failed: ${response.status} ${response.statusText}`);
    }
    return new Uint8Array(await response.arrayBuffer());
  }

  async post(url: string, body: string, headers: Record<string, string>): Promise<Uint8Array> {
    const response = await fetch(url, { method: 'POST', body, headers });
    if (!response.ok) {
      throw new Error(`HTTP POST ${url} failed: ${response.status} ${response.statusText}`);
    }
    return new Uint8Array(await response.arrayBuffer());
  }
}
