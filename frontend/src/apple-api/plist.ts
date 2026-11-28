/**
 * Apple XML plist codec.
 *
 * Portal requests are plists and GSA responses can be plists or JSON, so we
 * need a self-contained parser: DOMParser is missing in the Node test env and
 * the payloads are small, so a tiny tokenizer is both simpler and portable.
 */

const XML_ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&apos;',
};

function escapeXml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => XML_ESCAPES[char] ?? char);
}

function encodeValue(value: unknown): string {
  if (value === null || value === undefined) return '<string></string>';
  if (value instanceof Date) return `<date>${value.toISOString()}</date>`;
  if (typeof value === 'boolean') return value ? '<true/>' : '<false/>';
  if (typeof value === 'number') {
    return Number.isInteger(value) ? `<integer>${value}</integer>` : `<real>${value}</real>`;
  }
  if (typeof value === 'string') return `<string>${escapeXml(value)}</string>`;
  if (Array.isArray(value)) return `<array>${value.map(encodeValue).join('')}</array>`;
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .map(([key, entry]) => `<key>${escapeXml(key)}</key>${encodeValue(entry)}`)
      .join('');
    return `<dict>${entries}</dict>`;
  }
  return `<string>${escapeXml(String(value))}</string>`;
}

/** Serialize a JS object into an Apple XML plist document. */
export function encodePlist(value: Record<string, unknown>) {
  const xml = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    encodeValue(value),
    '</plist>',
  ].join('\n');
  const encoded = new TextEncoder().encode(xml);
  // Copy onto a concrete ArrayBuffer so the value satisfies BodyInit.
  const body = new Uint8Array(new ArrayBuffer(encoded.byteLength));
  body.set(encoded);
  return body;
}

interface Token {
  kind: 'open' | 'close' | 'text';
  name: string;
  text: string;
}

const TOKEN_PATTERN = /<\s*(\/?)\s*([A-Za-z0-9_]+)\s*(\/?)>|<!\[CDATA\[([\s\S]*?)\]\]>|([^<]+)/g;

function tokenize(xml: string): Token[] {
  const tokens: Token[] = [];
  TOKEN_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = TOKEN_PATTERN.exec(xml)) !== null) {
    if (match[4] !== undefined) {
      tokens.push({ kind: 'text', name: '', text: match[4] });
    } else if (match[5] !== undefined) {
      tokens.push({ kind: 'text', name: '', text: match[5] });
    } else {
      const [, closing, name, selfClosing] = match;
      if (name === '?xml' || name === '!DOCTYPE') continue;
      if (closing === '/') tokens.push({ kind: 'close', name, text: '' });
      else if (selfClosing === '/') {
        tokens.push({ kind: 'open', name, text: '' });
        tokens.push({ kind: 'close', name, text: '' });
      } else tokens.push({ kind: 'open', name, text: '' });
    }
  }
  return tokens;
}

function decodeEntities(value: string): string {
  return value
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, code: string) => String.fromCodePoint(Number(code)))
    .replace(/&amp;/g, '&');
}

const SCALAR_TAGS = new Set(['string', 'integer', 'real', 'date', 'data', 'key']);

/** Parse an Apple XML plist document into plain JS values. */
export function parsePlist(data: Uint8Array | string): Record<string, unknown> {
  const xml = typeof data === 'string' ? data : new TextDecoder().decode(data);
  const tokens = tokenize(xml);

  let index = 0;

  function readScalar(tag: string): unknown {
    let text = '';
    while (index < tokens.length) {
      const token = tokens[index];
      if (token.kind === 'close' && token.name === tag) {
        index += 1;
        break;
      }
      if (token.kind === 'open') {
        // Nested markup inside a scalar: skip the whole subtree.
        const nested = token.name;
        index += 1;
        readScalar(nested);
        continue;
      }
      text += token.text;
      index += 1;
    }
    const decoded = decodeEntities(text);
    if (tag === 'integer') return Number.parseInt(decoded.trim(), 10);
    if (tag === 'real') return Number.parseFloat(decoded.trim());
    if (tag === 'date') return new Date(decoded.trim());
    if (tag === 'data') return decoded.replace(/\s+/g, '');
    return decoded;
  }

  function readNode(): unknown {
    while (index < tokens.length) {
      const token = tokens[index];
      if (token.kind !== 'open') {
        index += 1;
        continue;
      }
      index += 1;
      const { name } = token;
      if (SCALAR_TAGS.has(name)) return readScalar(name);
      if (name === 'true') {
        skipToClose(name);
        return true;
      }
      if (name === 'false') {
        skipToClose(name);
        return false;
      }
      if (name === 'dict') return readDict();
      if (name === 'array') return readArray();
      if (name === 'plist') continue;
      skipToClose(name);
    }
    return undefined;
  }

  function skipToClose(tag: string): void {
    while (index < tokens.length) {
      const token = tokens[index];
      index += 1;
      if (token.kind === 'close' && token.name === tag) return;
    }
  }

  function readDict(): Record<string, unknown> {
    const result: Record<string, unknown> = {};
    while (index < tokens.length) {
      const token = tokens[index];
      if (token.kind === 'close' && token.name === 'dict') {
        index += 1;
        return result;
      }
      if (token.kind === 'open' && token.name === 'key') {
        index += 1;
        const key = String(readScalar('key'));
        if (index < tokens.length && tokens[index].kind === 'close' && tokens[index].name === 'dict') {
          index += 1;
          return result;
        }
        result[key] = readNode();
        continue;
      }
      index += 1;
    }
    return result;
  }

  function readArray(): unknown[] {
    const result: unknown[] = [];
    while (index < tokens.length) {
      const token = tokens[index];
      if (token.kind === 'close' && token.name === 'array') {
        index += 1;
        return result;
      }
      if (token.kind !== 'open') {
        index += 1;
        continue;
      }
      result.push(readNode());
    }
    return result;
  }

  // A dict is the expected root; `plist` wrapper is skipped by readNode/readDict.
  while (index < tokens.length) {
    const token = tokens[index];
    if (token.kind === 'open' && token.name === 'dict') {
      index += 1;
      return readDict();
    }
    if (token.kind === 'open' && token.name === 'plist') {
      index += 1;
      continue;
    }
    index += 1;
  }
  return {};
}
