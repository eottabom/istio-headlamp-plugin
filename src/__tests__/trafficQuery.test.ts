import { describe, expect, it } from 'vitest';
import {
  anyOf,
  clusterIdQuery,
  flowHistoryQuery,
  historyQuery,
  historyRange,
  namespaceTrafficQuery,
  workloadTrafficQuery,
} from '../lib/trafficQuery';

const count = (s: string, part: string) => s.split(part).length - 1;
const BYTES = [
  'istio_tcp_sent_bytes_total',
  'istio_tcp_received_bytes_total',
  'istio_request_bytes_sum',
  'istio_response_bytes_sum',
];
const WL =
  'source_workload_namespace, source_workload, destination_workload_namespace, destination_workload';
const CLUSTERS = 'source_cluster, destination_cluster';
/** The pair a source report is matched on: its workloads and their clusters. */
const PAIR = `unless on (${WL}, ${CLUSTERS})`;

describe('traffic queries', () => {
  const ns = namespaceTrafficQuery('5m');
  const wl = workloadTrafficQuery(['shop'], '1m');

  it('aggregate in Prometheus: namespace pairs, or workload pairs', () => {
    expect(ns).toMatch(
      /^sum by \(source_workload_namespace, destination_workload_namespace, source_cluster, destination_cluster, connection_security_policy, reporter\)/
    );
    expect(
      wl.startsWith(
        `sum by (${WL}, ${CLUSTERS}, source_app, destination_app, connection_security_policy, reporter)`
      )
    ).toBe(true);
    expect(ns).not.toMatch(/^sum by \([^)]*source_app/);
  });

  it('read each byte metric apart, so sent and received do not collide', () => {
    expect(count(ns, 'label_replace(')).toBe(12);
    for (const m of ['istio_tcp_sent_bytes_total{', 'istio_request_bytes_sum{']) {
      expect(ns).toContain(m);
    }
    expect(ns).not.toContain('__name__');
  });

  it('keep source reports only for pairs no destination reports, in any byte metric', () => {
    const [kept, dropIf] = ns.split(PAIR);
    expect(dropIf).toBeDefined();
    for (const m of BYTES) {
      expect(dropIf).toContain(`${m}{reporter="destination"`);
      expect(kept).toContain(`${m}{reporter="source"`);
    }
    expect(dropIf).not.toContain('reporter="source"');
    expect(ns).not.toContain('connection_security_policy!=');
  });

  it('filter on the namespaces, both directions, in every selector', () => {
    expect(count(wl, 'source_workload_namespace=~"shop"')).toBe(12);
    expect(count(wl, 'destination_workload_namespace=~"shop"')).toBe(12);
    expect(workloadTrafficQuery(['a', 'b'])).toContain('=~"a|b"');
    expect(anyOf(['a.b', 'c"d'])).toBe('a\\\\.b|c\\"d');
  });

  it('are balanced', () => {
    for (const q of [ns, wl]) {
      expect(count(q, '(')).toBe(count(q, ')'));
    }
  });
});

describe('history query', () => {
  const wl = historyQuery({ namespace: 'shop', workload: 'web' });
  const cut = wl.indexOf('"dir", "in"');
  const [inSide, outSide] = [wl.slice(0, cut + 11), wl.slice(cut + 11)];

  it('reads In and Out of the node in one query, by policy, reporter and clusters, tagged with dir', () => {
    expect(inSide).toMatch(
      /^label_replace\(sum by \(connection_security_policy, reporter, source_cluster, destination_cluster, self\)/
    );
    expect(inSide).toContain('"dir", "in"');
    expect(outSide).toContain('"dir", "out"');
    expect(inSide).toContain('destination_workload_namespace="shop", destination_workload="web"');
    expect(outSide).toContain('source_workload_namespace="shop", source_workload="web"');
    expect(wl).toContain('[10m]');
  });

  it('counts a flow once, as the map does', () => {
    expect(count(inSide, PAIR)).toBe(1);
    expect(count(inSide, 'reporter="source"')).toBe(4);
  });

  it('picks an app by label, and a namespace by its name alone', () => {
    expect(historyQuery({ namespace: 'shop', app: 'web' })).toContain('destination_app="web"');
    expect(historyQuery({ namespace: 'shop' })).not.toContain('!=');
    expect(historyQuery({ namespace: 'a"b' })).toContain('"a\\"b"');
  });

  // A namesake in another cluster is a peer the map draws, so nothing is left out by name.
  it('tags the traffic of a node with its namesakes, for the parser to sort by cluster', () => {
    expect(wl).not.toContain('vector(1)');
    expect(inSide).toContain(
      '"peer", "/", "source_workload_namespace", "source_workload"), "self", "1", "peer", "shop/web")'
    );
    expect(outSide).toContain(
      '"peer", "/", "destination_workload_namespace", "destination_workload"), "self", "1", "peer", "shop/web")'
    );
    const app = historyQuery({ namespace: 'shop', app: 'web' });
    expect(app).toContain(
      '"source_workload_namespace", "source_app"), "self", "1", "peer", "shop/web")'
    );
    expect(historyQuery({ namespace: 'my.ns' })).toContain(
      '"self", "1", "source_workload_namespace", "my\\\\.ns")'
    );
    expect(flowHistoryQuery({ namespace: 'a' }, { namespace: 'b' })).not.toContain('"self"');
  });

  it('keeps a node outside the selection to its peers in it', () => {
    const q = historyQuery({ namespace: 'mon', workload: 'api', peers: ['pay', 'shop'] });
    expect(q).toContain(
      'destination_workload_namespace="mon", destination_workload="api", source_workload_namespace=~"pay|shop"'
    );
    expect(q).toContain(
      'source_workload_namespace="mon", source_workload="api", destination_workload_namespace=~"pay|shop"'
    );
    const ns = historyQuery({ namespace: 'mon', peers: ['shop'] });
    expect(ns).toContain('destination_workload_namespace="mon", source_workload_namespace=~"shop"');
    const edge = flowHistoryQuery({ namespace: 'mon', peers: ['shop'] }, { namespace: 'shop' });
    expect(edge).not.toContain('=~');
  });

  it('is balanced', () => {
    expect(count(wl, '(')).toBe(count(wl, ')'));
  });
});

describe('flow history query', () => {
  const q = flowHistoryQuery({ namespace: 'shop', workload: 'web' }, { namespace: 'b' });

  it('reads one edge, both ends in every selector, tagged as In of an edge', () => {
    expect(q).toMatch(
      /^label_replace\(label_replace\(sum by \(connection_security_policy, reporter, source_cluster, destination_cluster\)/
    );
    expect(q).toContain(
      'source_workload_namespace="shop", source_workload="web", destination_workload_namespace="b"'
    );
    expect(q).not.toContain('!=');
    expect(q).toContain('"dir", "in"');
    expect(q).toContain('"edge", "true"');
    expect(count(q, PAIR)).toBe(1);
    expect(count(q, '(')).toBe(count(q, ')'));
  });
});

describe('historyRange', () => {
  it('covers 24 h on the 10 minute grid, up to the last step passed', () => {
    // 2026-12-07T12:03:20Z: the last point is 12:00, whose 10 minute window is full.
    const r = historyRange(Date.UTC(2026, 11, 7, 12, 3, 20));
    expect(r.end).toBe(Date.UTC(2026, 11, 7, 12) / 1000);
    expect(r.end - r.start).toBe(24 * 3600);
    expect(r.start % r.step).toBe(0);
    expect(historyRange(Date.UTC(2026, 11, 7, 12)).end).toBe(r.end);
  });
});

describe('cluster ID query', () => {
  const q = clusterIdQuery();

  it("groups the reporter's end by its cluster, every byte metric, no rate or namespace", () => {
    const of = (end: string) =>
      `group by (${end}_cluster) ({__name__=~"${BYTES.join('|')}", reporter="${end}"})`;
    expect(q).toBe(`${of('source')} or ${of('destination')}`);
  });
});
