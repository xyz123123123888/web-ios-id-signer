import { describe, expect, it } from 'vitest';
import { encodePlist, parsePlist } from './plist';

function decode(xml: Uint8Array): string {
  return new TextDecoder().decode(xml);
}

describe('plist codec', () => {
  it('encodes a document with the Apple plist envelope', () => {
    const xml = decode(encodePlist({ a: 'b' }));
    expect(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>')).toBe(true);
    expect(xml).toContain('<plist version="1.0">');
    expect(xml).toContain('<key>a</key><string>b</string>');
    expect(xml.endsWith('</plist>')).toBe(true);
  });

  it('round-trips nested dicts, arrays and scalars', () => {
    const source = {
      Header: { Version: '1.0.1' },
      Request: {
        o: 'init',
        protocolVersion: 2,
        bootstrap: true,
        pbe: false,
        ratio: 1.5,
        apps: ['com.apple.gs.xcode.auth', 'com.apple.gs.ids'],
        nested: [{ n: 1 }, { n: 2 }],
      },
    };

    const parsed = parsePlist(encodePlist(source));
    expect(parsed).toEqual(source);
  });

  it('decodes dates as Date instances', () => {
    const parsed = parsePlist(encodePlist({ at: new Date('2026-01-02T03:04:05Z') }));
    expect(parsed['at']).toBeInstanceOf(Date);
    expect((parsed['at'] as Date).toISOString()).toBe('2026-01-02T03:04:05.000Z');
  });

  it('keeps <data> payloads as whitespace-free base64 strings', () => {
    const xml = `<?xml version="1.0"?><plist version="1.0"><dict>
      <key>c</key><data>
        AAEC
        AwQF
      </data>
    </dict></plist>`;
    expect(parsePlist(xml)['c']).toBe('AAECAwQF');
  });

  it('unescapes XML entities in keys and values', () => {
    const source = { 'a<b': 'x & y "quoted" <tag>' };
    expect(parsePlist(encodePlist(source))).toEqual(source);
  });

  it('decodes CDATA as text', () => {
    const xml = '<plist><dict><key>k</key><string><![CDATA[a & b]]></string></dict></plist>';
    expect(parsePlist(xml)['k']).toBe('a & b');
  });

  it('returns an empty object for an empty dict', () => {
    expect(parsePlist('<plist version="1.0"><dict></dict></plist>')).toEqual({});
  });
});
