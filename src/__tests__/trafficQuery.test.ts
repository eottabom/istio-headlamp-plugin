import { describe, expect, it } from 'vitest';
import {
  anyOf,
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

describe('traffic queries', () => {
  const ns = namespaceTrafficQuery('5m');
  const wl = workloadTrafficQuery(['shop'], '1m');

  it('aggregate in Prometheus: namespace pairs, or workload pairs', () => {
    expect(ns).toMatch(
      /^sum by \(source_workload_namespace, destination_workload_namespace, connection_security_policy, reporter\)/
    );
    expect(
      wl.startsWith(
        `sum by (${WL}, source_app, destination_app, connection_security_policy, reporter)`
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
    const [kept, dropIf] = ns.split(`unless on (${WL})`);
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

  it('reads In and Out of the node in one query, by policy and reporter, tagged with dir', () => {
    expect(inSide).toMatch(/^label_replace\(sum by \(connection_security_policy, reporter\)/);
    expect(inSide).toContain('"dir", "in"');
    expect(outSide).toContain('"dir", "out"');
    expect(inSide).toContain('destination_workload_namespace="shop", destination_workload="web"');
    expect(outSide).toContain('source_workload_namespace="shop", source_workload="web"');
    expect(wl).toContain('[10m]');
  });

  it('counts a flow once, as the map does', () => {
    expect(count(inSide, `unless on (${WL})`)).toBe(1);
    expect(count(inSide, 'reporter="source"')).toBe(4);
  });

  it('picks an app by label, and leaves a namespace its own traffic out', () => {
    expect(historyQuery({ namespace: 'shop', app: 'web' })).toContain('destination_app="web"');
    const ns = historyQuery({ namespace: 'shop' });
    expect(ns).toContain(
      'destination_workload_namespace="shop", source_workload_namespace!="shop"'
    );
    expect(historyQuery({ namespace: 'a"b' })).toContain('"a\\"b"');
  });

  it('leaves out the traffic of a workload or an app with itself, as the map does', () => {
    expect(inSide).toContain(
      'unless on (source_workload_namespace, source_workload) ' +
        'label_replace(label_replace(vector(1), "source_workload_namespace", "shop", "", ""), ' +
        '"source_workload", "web", "", "")'
    );
    expect(outSide).toContain(
      'unless on (destination_workload_namespace, destination_workload) label_replace('
    );
    const app = historyQuery({ namespace: 'shop', app: 'web' });
    expect(app).toContain('unless on (source_workload_namespace, source_app)');
    expect(app).toContain('"destination_app", "web", "", "")');
    expect(historyQuery({ namespace: 'shop' })).not.toContain('vector(1)');
    expect(flowHistoryQuery({ namespace: 'a' }, { namespace: 'b' })).not.toContain('vector(1)');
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
    expect(ns).toContain('source_workload_namespace!="mon", source_workload_namespace=~"shop"');
    const edge = flowHistoryQuery({ namespace: 'mon', peers: ['shop'] }, { namespace: 'shop' });
    expect(edge).not.toContain('=~');
  });

  it('is balanced', () => {
    expect(count(wl, '(')).toBe(count(wl, ')'));
  });
});

describe('flow history query', () => {
  const q = flowHistoryQuery({ namespace: 'shop', workload: 'web' }, { namespace: 'b' });

  it('reads one edge, both ends in every selector, tagged as In', () => {
    expect(q).toMatch(/^label_replace\(sum by \(connection_security_policy, reporter\)/);
    expect(q).toContain(
      'source_workload_namespace="shop", source_workload="web", destination_workload_namespace="b"'
    );
    expect(q).not.toContain('!=');
    expect(q).toContain('"dir", "in"');
    expect(count(q, `unless on (${WL})`)).toBe(1);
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
