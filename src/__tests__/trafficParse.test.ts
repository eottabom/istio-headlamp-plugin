import { describe, expect, it } from 'vitest';
import {
  clusterIdFromResult,
  flowsFromResult,
  formatRate,
  historyFromResult,
  isOutside,
  mapOfRemote,
  OUTSIDE_IN,
  OUTSIDE_OUT,
  remoteId,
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
const mtlsFlow = (bytesPerSec: number) => ({ security: 'mtls' as const, bytesPerSec });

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

  it('draws a peer of another cluster as that cluster, never as a local workload', () => {
    const at = (reporter: string, from: string, to: string) => ({
      ...mtls,
      reporter,
      source_cluster: from,
      destination_cluster: to,
      source_app: 'web',
      destination_app: 'web',
    });
    expect(
      flowsFromResult([
        // B's web calls this cluster's web: same name, another workload.
        wl('shop', 'web', 'shop', 'web', at('destination', 'b', 'a'), 1),
        wl('shop', 'web', 'shop', 'api', at('source', 'a', 'b'), 2),
        wl('shop', 'web', 'shop', 'api', at('destination', 'a', 'a'), 4),
        ns('shop', 'shop', at('destination', 'b', 'a'), 8),
      ])
    ).toEqual([
      { source: remoteId('b'), target: 'shop/web', targetApp: 'web', ...mtlsFlow(1) },
      { source: 'shop/web', target: remoteId('b'), sourceApp: 'web', ...mtlsFlow(2) },
      {
        source: 'shop/web',
        target: 'shop/api',
        sourceApp: 'web',
        targetApp: 'web',
        ...mtlsFlow(4),
      },
      { source: remoteId('b'), target: 'shop', targetApp: 'web', ...mtlsFlow(8) },
    ]);
  });

  it('places a peer only when both clusters are known, or neither', () => {
    const at = (reporter: string, from?: string, to?: string) => ({
      ...mtls,
      reporter,
      ...(from && { source_cluster: from }),
      ...(to && { destination_cluster: to }),
    });
    expect(
      flowsFromResult([
        // Its cluster is unknown, so it may be anywhere: not the local db.
        wl('shop', 'web', 'shop', 'db', at('destination', 'unknown', 'b'), 1),
        wl('shop', 'web', 'shop', 'db', at('source', 'a', 'unknown'), 2),
        // The reporter's cluster is unknown: the peer's cluster may not be this one.
        wl('shop', 'web', 'shop', 'db', at('destination', 'b', 'unknown'), 4),
        // No cluster at all: one cluster, every end is local.
        wl('shop', 'web', 'shop', 'db', at('destination'), 8),
        wl('shop', 'web', 'shop', 'db', at('destination', 'unknown', 'unknown'), 16),
        // Outside the mesh, whatever its cluster.
        wl('shop', 'web', 'unknown', 'unknown', at('source', 'a', 'unknown'), 32),
      ])
    ).toEqual([
      { source: remoteId('unknown'), target: 'shop/db', ...mtlsFlow(1) },
      { source: 'shop/web', target: remoteId('unknown'), ...mtlsFlow(2) },
      { source: remoteId('b'), target: 'shop/db', ...mtlsFlow(4) },
      { source: 'shop/web', target: 'shop/db', ...mtlsFlow(24) },
      { source: 'shop/web', target: OUTSIDE_OUT, ...mtlsFlow(32) },
    ]);
  });

  // The limit the README states: a Prometheus shared by clusters mixes their own flows.
  it("takes every reporter's cluster as the map's, as one Prometheus serves one cluster", () => {
    const within = (cluster: string) => ({
      ...mtls,
      reporter: 'destination',
      source_cluster: cluster,
      destination_cluster: cluster,
    });
    expect(
      flowsFromResult([
        wl('shop', 'web', 'shop', 'db', within('a'), 1),
        wl('shop', 'web', 'shop', 'db', within('b'), 2),
      ])
    ).toEqual([{ source: 'shop/web', target: 'shop/db', ...mtlsFlow(3) }]);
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

  describe('in a mesh of several clusters, as the map of cluster b', () => {
    const flow = (dir: string, from: string, to: string, v: string, extra = {}) => ({
      metric: {
        dir,
        connection_security_policy: 'mutual_tls',
        reporter: 'destination',
        source_cluster: from,
        destination_cluster: to,
        ...extra,
      },
      values: [[600, v]] as [number, string][],
    });
    const mtlsAt600 = (h: { in: { mtls: number | null }[]; out: { mtls: number | null }[] }) => ({
      in: h.in[0].mtls,
      out: h.out[0].mtls,
    });

    it("reads a node's flows with any peer, and none of a namesake elsewhere", () => {
      // b's db, In: from b's web (1) and from a's web (2).
      const h = historyFromResult(
        [
          flow('in', 'b', 'b', '1'),
          flow('in', 'a', 'b', '2'),
          // Out of a's db, reported by its peer in b: a's db is not this node.
          flow('out', 'a', 'b', '4'),
        ],
        range
      );
      expect(mtlsAt600(h)).toEqual({ in: 3, out: null });
    });

    it("reads an edge's flows only when both ends are in this cluster", () => {
      // b's web -> b's db; a's web -> b's db is another edge, from cluster a.
      const edge = { edge: 'true' };
      const h = historyFromResult(
        [flow('in', 'b', 'b', '1', edge), flow('in', 'a', 'b', '2', edge)],
        range
      );
      expect(mtlsAt600(h).in).toBe(1);
    });

    it('leaves out a node with itself, but not with its namesake of another cluster', () => {
      const self = { self: '1' };
      const h = historyFromResult(
        [flow('in', 'b', 'b', '1', self), flow('in', 'a', 'b', '2', self)],
        range
      );
      expect(mtlsAt600(h).in).toBe(2);
    });

    it('reads every flow when no cluster is reported, as before', () => {
      const h = historyFromResult(
        [
          {
            metric: {
              dir: 'in',
              connection_security_policy: 'mutual_tls',
              reporter: 'destination',
            },
            values: [[600, '1']] as [number, string][],
          },
          {
            metric: {
              dir: 'in',
              connection_security_policy: 'mutual_tls',
              reporter: 'destination',
              self: '1',
            },
            values: [[600, '2']] as [number, string][],
          },
        ],
        range
      );
      expect(mtlsAt600(h).in).toBe(1);
    });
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

describe('clusterIdFromResult', () => {
  const src = (c?: string) => ({ metric: c === undefined ? {} : { source_cluster: c } });
  const dst = (c?: string) => ({ metric: c === undefined ? {} : { destination_cluster: c } });

  it('names the one cluster both reports agree on', () => {
    expect(clusterIdFromResult([src('east'), dst('east')])).toBe('east');
    expect(clusterIdFromResult([dst('east')])).toBe('east');
  });

  it('names none for clusters that disagree, as from a Prometheus shared by clusters', () => {
    expect(clusterIdFromResult([src('east'), dst('west')])).toBeNull();
  });

  it('leaves out unknown and missing labels', () => {
    expect(clusterIdFromResult([src('unknown'), src(), dst('east')])).toBe('east');
    expect(clusterIdFromResult([src('unknown'), dst('')])).toBeNull();
    expect(clusterIdFromResult([])).toBeNull();
    expect(clusterIdFromResult(undefined)).toBeNull();
  });
});

describe('mapOfRemote', () => {
  const ids = { a: 'Kubernetes', b: 'east', c: null };

  it("leads a remote peer to the one cluster with that ID, not the map's own", () => {
    expect(mapOfRemote(remoteId('east'), ids, 'a')).toBe('b');
    expect(mapOfRemote(remoteId('east'), ids, 'b')).toBeNull();
  });

  it('leads nowhere with no match or several', () => {
    expect(mapOfRemote(remoteId('west'), ids, 'a')).toBeNull();
    expect(mapOfRemote(remoteId('east'), { ...ids, c: 'east' }, 'a')).toBeNull();
  });

  it('leads nowhere until every cluster has its ID read', () => {
    expect(mapOfRemote(remoteId('east'), { ...ids, d: undefined }, 'a')).toBeNull();
  });

  it('leads nowhere for an unknown cluster or a local peer', () => {
    expect(mapOfRemote(remoteId('unknown'), { ...ids, c: 'unknown' }, 'a')).toBeNull();
    expect(mapOfRemote('east', ids, 'a')).toBeNull();
  });
});
