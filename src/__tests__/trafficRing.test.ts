import { describe, expect, it } from 'vitest';
import { arcPath, MIN_ARC, shareArcs, shareText } from '../lib/trafficRing';

const sec = (mtls: number, plain: number, unknown: number) => ({
  mtls,
  'no-mtls': plain,
  unknown,
});
const NAMES = { mtls: 'mTLS', 'no-mtls': 'No mTLS', unknown: 'mTLS not reported' };

describe('shareArcs', () => {
  it('draws nothing without bytes', () => {
    expect(shareArcs(sec(0, 0, 0))).toEqual([]);
  });

  it('gives one kind the whole ring', () => {
    expect(shareArcs(sec(0, 4, 0))).toEqual([{ kind: 'no-mtls', start: 0, end: 360 }]);
  });

  it('splits the ring by share, in the order of the chips, round to 360', () => {
    const arcs = shareArcs(sec(2, 1, 1));
    expect(arcs.map(a => [a.kind, a.start, a.end])).toEqual([
      ['mtls', 0, 180],
      ['no-mtls', 180, 270],
      ['unknown', 270, 360],
    ]);
  });

  it('keeps a small share visible, taking the room from the others', () => {
    const arcs = shareArcs(sec(99, 1, 0));
    expect(arcs[1].end - arcs[1].start).toBe(MIN_ARC);
    expect(arcs[0].end - arcs[0].start).toBe(360 - MIN_ARC);
    expect(arcs[arcs.length - 1].end).toBe(360);
  });

  // Taken from the largest alone, 50.1% mTLS drew smaller than 49.8% No mTLS.
  it('never draws a larger share smaller than another', () => {
    const size = (a: { start: number; end: number }) => a.end - a.start;
    const [mtls, plain] = shareArcs(sec(501, 498, 1));
    expect(size(mtls)).toBeGreaterThan(size(plain));
    let seed = 5;
    const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    for (let run = 0; run < 500; run++) {
      const bytes = sec(rnd() ** 3 * 1000, rnd() ** 3 * 1000, rnd() < 0.3 ? 0 : rnd() ** 3 * 1000);
      const arcs = shareArcs(bytes);
      const by = new Map(arcs.map(a => [a.kind, size(a)]));
      expect(arcs[arcs.length - 1].end).toBeCloseTo(360, 9);
      for (const a of arcs) {
        expect(size(a)).toBeGreaterThanOrEqual(MIN_ARC - 1e-9);
        for (const b of arcs)
          if (bytes[a.kind] > bytes[b.kind])
            expect(by.get(a.kind)!).toBeGreaterThanOrEqual(by.get(b.kind)! - 1e-9);
      }
    }
  });
});

describe('arcPath', () => {
  it('goes clockwise from 12 o’clock', () => {
    expect(arcPath(26, 26, 24, 0, 90)).toBe('M 26 2 A 24 24 0 0 1 50 26');
  });

  it('takes the long way past half the circle', () => {
    expect(arcPath(26, 26, 24, 90, 360)).toBe('M 50 26 A 24 24 0 1 1 26 2');
    expect(arcPath(26, 26, 24, 0, 180)).toContain(' 0 0 1 ');
  });
});

describe('shareText', () => {
  it('says the shares of what is shown, a tiny one as under 1% and a mix never 100%', () => {
    expect(shareText(sec(77, 23, 0), NAMES)).toBe('mTLS 77%, No mTLS 23% of the traffic shown');
    expect(shareText(sec(999, 1, 0), NAMES)).toBe('mTLS >99%, No mTLS <1% of the traffic shown');
    expect(shareText(sec(5, 0, 0), NAMES)).toBe('mTLS 100% of the traffic shown');
    expect(shareText(sec(0, 0, 0), NAMES)).toBe('No traffic shown');
  });
});
