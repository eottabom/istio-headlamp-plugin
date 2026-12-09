import { describe, expect, it } from 'vitest';
import {
  flowsFromResult,
  formatRate,
  historyFromResult,
  isOutside,
  OUTSIDE_IN,
  OUTSIDE_OUT,
  withNow,
} from '../lib/trafficParse';

const sample = (metric: Record<string, string>, v: number) => ({
  metric,
  value: [0, String(v)] as [number, string],
});
const wl = (sns: string, swl: string, dns: string, dwl: string, extra = {}, v = 1) =>
  sample(
    {
      source_workload_namespace: sns,
      source_workload: swl,
      destination_workload_namespace: dns,
      destination_workload: dwl,
      ...extra,
    },
    v
  );
const ns = (sns: string, dns: string, extra = {}, v = 1) =>
  sample({ source_workload_namespace: sns, destination_workload_namespace: dns, ...extra }, v);
const mtls = { connection_security_policy: 'mutual_tls' };
const unreported = { connection_security_policy: 'unknown' };

describe('flowsFromResult', () => {
  it('reads namespace pairs and tells mTLS from the rest', () => {
    expect(flowsFromResult([ns('a', 'b', mtls, 10), ns('unknown', 'b', unreported, 5)])).toEqual([
      { source: 'a', target: 'b', security: 'mtls', bytesPerSec: 10 },
      { source: OUTSIDE_IN, target: 'b', security: 'unknown', bytesPerSec: 5 },
    ]);
  });

  it('counts only plaintext (none) as no mTLS, and an unreported policy apart', () => {
    const none = { connection_security_policy: 'none' };
    // A source report always says unknown, and some of those flows are mTLS.
    expect(
      flowsFromResult([ns('a', 'b', none, 1), ns('c', 'b', unreported, 2), ns('d', 'b', {}, 4)])
    ).toEqual([
      { source: 'a', target: 'b', security: 'no-mtls', bytesPerSec: 1 },
      { source: 'c', target: 'b', security: 'unknown', bytesPerSec: 2 },
      { source: 'd', target: 'b', security: 'unknown', bytesPerSec: 4 },
    ]);
  });

  it('reads unknown as plaintext only from a destination (ztunnel taking plaintext in)', () => {
    const from = (reporter: string) => ({ ...unreported, reporter });
    expect(
      flowsFromResult([ns('a', 'b', from('destination'), 1), ns('c', 'b', from('source'), 2)])
    ).toEqual([
      { source: 'a', target: 'b', security: 'no-mtls', bytesPerSec: 1 },
      { source: 'c', target: 'b', security: 'unknown', bytesPerSec: 2 },
    ]);
  });

  it('reads workload pairs and sums series of the same pair and security', () => {
    expect(
      flowsFromResult([
        wl('a', 'web', 'b', 'db', mtls, 1),
        wl('a', 'web', 'b', 'db', mtls, 2),
        wl('a', 'web', 'unknown', 'unknown', unreported, 3),
      ])
    ).toEqual([
      { source: 'a/web', target: 'b/db', security: 'mtls', bytesPerSec: 3 },
      { source: 'a/web', target: OUTSIDE_OUT, security: 'unknown', bytesPerSec: 3 },
    ]);
  });

  it('drops zero rates and flows unknown at both ends', () => {
    expect(
      flowsFromResult([
        ns('a', 'b', mtls, 0),
        wl('unknown', 'unknown', 'unknown', 'unknown', unreported, 1),
        { metric: {} },
      ])
    ).toEqual([]);
    expect(flowsFromResult(undefined)).toEqual([]);
  });

  it('reads namespaces named outside-in and outside-out as namespaces', () => {
    const flows = flowsFromResult([ns('outside-in', 'outside-out', mtls, 1)]);
    expect(flows).toEqual([
      { source: 'outside-in', target: 'outside-out', security: 'mtls', bytesPerSec: 1 },
    ]);
    expect(flows.some(f => isOutside(f.source) || isOutside(f.target))).toBe(false);
  });
});

describe('app labels', () => {
  it('are kept on flows when known', () => {
    const extra = { ...mtls, source_app: 'web', destination_app: 'unknown' };
    const [f] = flowsFromResult([wl('a', 'web-v1', 'b', 'db', extra)]);
    expect(f.sourceApp).toBe('web');
    expect(f.targetApp).toBeUndefined();
  });
});

describe('formatRate', () => {
  it('scales units', () => {
    expect(formatRate(5)).toBe('5.0 B/s');
    expect(formatRate(2300)).toBe('2.3 kB/s');
    expect(formatRate(45_000_000)).toBe('45 MB/s');
  });
});

describe('historyFromResult', () => {
  const series = (
    dir: string,
    policy: string,
    values: [number, string][],
    reporter = 'destination'
  ) => ({
    metric: { dir, connection_security_policy: policy, reporter },
    values,
  });
  const range = { start: 600, end: 1800, step: 600 };

  it('splits In and Out by security as the map does, every step, in milliseconds', () => {
    const h = historyFromResult(
      [
        series('in', 'mutual_tls', [
          [1200, '5'],
          [600, '4'],
        ]),
        series('in', 'unknown', [[600, '1']]),
        series('in', 'none', [[600, '2']]),
        series('in', 'unknown', [[600, '6']], 'source'),
        series('out', 'mutual_tls', [[600, '3']]),
      ],
      range
    );
    expect(h.in).toEqual([
      { t: 600_000, mtls: 4, 'no-mtls': 3, unknown: 6 },
      { t: 1_200_000, mtls: 5, 'no-mtls': 0, unknown: 0 },
      { t: 1_800_000, mtls: null, 'no-mtls': null, unknown: null },
    ]);
    expect(h.out.map(p => p.mtls)).toEqual([3, null, null]);
  });

  it('skips series without a direction and values that are not numbers', () => {
    const h = historyFromResult(
      [series('', 'mutual_tls', [[600, '1']]), series('in', 'mutual_tls', [[600, 'NaN']])],
      range
    );
    expect(h.in.every(p => p.mtls === null)).toBe(true);
    expect(historyFromResult(undefined, range).out).toHaveLength(3);
  });
});

describe('withNow', () => {
  const points = [
    { t: 600_000, mtls: 4, 'no-mtls': 0, unknown: 0 },
    { t: 1_200_000, mtls: null, 'no-mtls': null, unknown: null },
  ];

  it('ends the history with the map rates at the time they were read', () => {
    expect(withNow(points, 1_500_000, { mtls: 7, 'no-mtls': 1, unknown: 2 })).toEqual([
      ...points,
      { t: 1_500_000, mtls: 7, 'no-mtls': 1, unknown: 2 },
    ]);
  });

  it('adds nothing for rates read before the last step', () => {
    expect(withNow(points, 1_200_000, { mtls: 7, 'no-mtls': 1, unknown: 2 })).toBe(points);
  });
});
