import { describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  MAX_ACTIVE_SHARES,
  ShareStore,
  parseCreateRequest,
  sharePageHtml,
} from '../share-links.js';

const tmp = () => join(mkdtempSync(join(tmpdir(), 'share-')), 'share-links.json');

describe('parseCreateRequest', () => {
  it('accepts a duration in range and rejects others', () => {
    expect(parseCreateRequest({ durationSec: 3600 }, false)).toEqual({
      label: '',
      durationSec: 3600,
      untilPrintEnds: false,
    });
    expect(typeof parseCreateRequest({ durationSec: 10 }, false)).toBe('string');
    expect(typeof parseCreateRequest({ durationSec: 99 * 24 * 3600 }, false)).toBe('string');
    expect(typeof parseCreateRequest({ durationSec: 'x' }, false)).toBe('string');
  });
  it('allows until-print-ends only while printing', () => {
    expect(typeof parseCreateRequest({ untilPrintEnds: true }, false)).toBe('string');
    expect(parseCreateRequest({ untilPrintEnds: true, label: ' Sam ' }, true)).toEqual({
      label: 'Sam',
      durationSec: null,
      untilPrintEnds: true,
    });
  });
});

describe('ShareStore', () => {
  it('resolves a token until it expires, and stores only the hash', () => {
    let t = 1_000_000;
    const path = tmp();
    const s = new ShareStore(path, () => t);
    const r = s.create({ label: '', durationSec: 600, untilPrintEnds: false }, null);
    if (typeof r === 'string') throw new Error(r);
    expect(s.resolve(r.token)?.id).toBe(r.link.id);
    expect(readFileSync(path, 'utf-8')).not.toContain(r.token);
    t += 601_000;
    expect(s.resolve(r.token)).toBeNull();
    expect(s.removeExpired()).toEqual([r.link.id]);
  });

  it('ends print-bound links and keeps timed ones', () => {
    const s = new ShareStore(tmp());
    const a = s.create({ label: '', durationSec: null, untilPrintEnds: true }, 'x.gcode');
    const b = s.create({ label: '', durationSec: 600, untilPrintEnds: false }, null);
    if (typeof a === 'string' || typeof b === 'string') throw new Error('create failed');
    expect(s.endPrintLinks()).toEqual([a.link.id]);
    expect(s.resolve(a.token)).toBeNull();
    expect(s.resolve(b.token)).not.toBeNull();
  });

  it('revokes, persists across instances, and caps the number of links', () => {
    const path = tmp();
    const s = new ShareStore(path);
    const r = s.create({ label: 'x', durationSec: 600, untilPrintEnds: false }, null);
    if (typeof r === 'string') throw new Error(r);
    expect(new ShareStore(path).resolve(r.token)?.label).toBe('x');
    expect(s.revoke(r.link.id)?.id).toBe(r.link.id);
    expect(s.resolve(r.token)).toBeNull();
    for (let i = 0; i < MAX_ACTIVE_SHARES; i++)
      s.create({ label: '', durationSec: 600, untilPrintEnds: false }, null);
    expect(typeof s.create({ label: '', durationSec: 600, untilPrintEnds: false }, null)).toBe(
      'string',
    );
  });

  it('rejects malformed tokens', () => {
    const s = new ShareStore(tmp());
    expect(s.resolve('../../etc')).toBeNull();
    expect(s.resolve('')).toBeNull();
  });
});

describe('share page', () => {
  it('keeps the "ended" overlay hidden until the link actually ends', () => {
    // Regression: `.ended{display:flex}` overrode the `hidden` attribute, so every live
    // link showed "This link has ended." over a working stream.
    const html = sharePageHtml(false);
    expect(html).toMatch(/<div id="ended" class="ended" hidden>/);
    expect(html).toContain('.ended[hidden]{display:none}');
    expect(sharePageHtml(true)).toContain('Link expired');
  });
});
