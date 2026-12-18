import { describe, expect, it } from 'vitest';
import {
  buildGraph,
  bySecurity,
  defaultGroupBy,
  drawnNode,
  edgeFlows,
  edgeFocus,
  EdgeKind,
  findable,
  focusGraph,
  foldId,
  GraphView,
  historyTarget,
  isApp,
  levelOf,
  neighbourhood,
  nodeTotals,
  nodeTraffic,
  openedNamespace,
  structureKey,
  walkTo,
} from '../lib/trafficGraph';
import { Flow, OUTSIDE_IN, OUTSIDE_OUT, remoteId } from '../lib/trafficParse';

const all = new Set<EdgeKind>(['mtls', 'no-mtls', 'unknown']);
const top: GraphView = { namespaces: new Set(), kinds: all };
const inside = (...ns: string[]): GraphView => ({ namespaces: new Set(ns), kinds: all });
const flow = (source: string, target: string, security: Flow['security'], bytesPerSec = 1) => ({
  source,
  target,
  security,
  bytesPerSec,
});

describe('buildGraph at the namespace level', () => {
  it('draws a node per namespace and an edge per pair and security', () => {
    const g = buildGraph(
      [
        flow('a', 'b', 'mtls', 2),
        flow('a', 'b', 'no-mtls'),
        flow(OUTSIDE_IN, 'b', 'no-mtls'),
        flow('b', OUTSIDE_OUT, 'no-mtls'),
      ],
      top
    );
    expect(g.nodes.map(n => [n.id, n.kind])).toEqual([
      ['a', 'namespace'],
      ['b', 'namespace'],
      [OUTSIDE_IN, 'outside-in'],
      [OUTSIDE_OUT, 'outside-out'],
    ]);
    expect(g.edges.map(e => e.id)).toEqual([
      'a>b:mtls',
      'a>b:no-mtls',
      `${OUTSIDE_IN}>b:no-mtls`,
      `b>${OUTSIDE_OUT}:no-mtls`,
    ]);
  });

  it('draws another cluster as one node, whatever the grouping, with no history', () => {
    const b = remoteId('b');
    const flows = [flow(b, 'shop/web', 'mtls'), flow('shop/api', b, 'mtls')];
    for (const view of [top, inside('shop'), { ...top, groupBy: 'app' as const }]) {
      const g = buildGraph(flows, view);
      const node = g.nodes.find(n => n.id === b)!;
      expect(node).toMatchObject({ kind: 'remote', name: 'b' });
      expect(historyTarget(node, view)).toBeNull();
    }
  });

  it('draws no loop for traffic inside a node', () => {
    expect(buildGraph([flow('a', 'a', 'mtls')], top).edges).toEqual([]);
  });

  it('hides a kind, with the nodes only it linked', () => {
    const g = buildGraph([flow('a', 'b', 'mtls'), flow(OUTSIDE_IN, 'b', 'no-mtls')], {
      ...top,
      kinds: new Set<EdgeKind>(['mtls']),
    });
    expect(g.nodes.map(n => n.id)).toEqual(['a', 'b']);
  });
});

describe('buildGraph inside namespaces', () => {
  const flows = [
    flow('shop/web', 'shop/db', 'mtls'),
    flow('mon/scraper', 'shop/web', 'mtls'),
    flow('mon/agent', 'shop/db', 'mtls'),
  ];

  it('draws their workloads and folds other peers into their namespace, with a count', () => {
    const byId = new Map(buildGraph(flows, inside('shop')).nodes.map(n => [n.id, n]));
    expect(byId.get('shop/web')).toMatchObject({
      kind: 'workload',
      name: 'web',
      namespace: 'shop',
    });
    expect(byId.get('mon')).toMatchObject({ kind: 'namespace', count: 2 });
    expect(byId.has('mon/scraper')).toBe(false);
  });

  it('draws the workloads of every selected namespace', () => {
    const ids = buildGraph(flows, inside('shop', 'mon')).nodes.map(n => n.id);
    expect(ids).toEqual(expect.arrayContaining(['mon/scraper', 'mon/agent', 'shop/web']));
  });
});

describe('outside the mesh', () => {
  it('draws namespaces named outside-in and outside-out as namespaces', () => {
    const g = buildGraph([flow('outside-in', 'outside-out', 'mtls')], top);
    expect(g.nodes.map(n => [n.id, n.kind])).toEqual([
      ['outside-in', 'namespace'],
      ['outside-out', 'namespace'],
    ]);
  });
});

describe('defaultGroupBy', () => {
  it('groups by namespace for the whole cluster, by workload for a selection', () => {
    expect(defaultGroupBy([])).toBe('namespace');
    expect(defaultGroupBy(['shop'])).toBe('workload');
  });
});

describe('structureKey and neighbourhood', () => {
  it('ignore rates and order', () => {
    const a = buildGraph([flow('a', 'b', 'mtls', 1), flow('c', 'b', 'mtls', 1)], top);
    const b = buildGraph([flow('c', 'b', 'mtls', 9), flow('a', 'b', 'mtls', 5)], top);
    expect(structureKey(a)).toBe(structureKey(b));
    expect(structureKey(buildGraph([flow('a', 'b', 'mtls')], top))).not.toBe(structureKey(a));
  });

  it('keep the edges and neighbours of the selected node', () => {
    const g = buildGraph([flow('a', 'b', 'mtls'), flow('c', 'd', 'mtls')], top);
    const n = neighbourhood(g, 'a')!;
    expect([...n.nodes].sort()).toEqual(['a', 'b']);
    expect([...n.edges]).toEqual(['a>b:mtls']);
    expect(neighbourhood(g, null)).toBeNull();
  });

  it('fade nothing when the selected node is no longer drawn', () => {
    const g = buildGraph([flow('a', 'b', 'mtls')], top);
    expect(neighbourhood(g, 'fold:out:a')).toBeNull();
  });
});

describe('Group By', () => {
  it('reads namespace pairs only when grouped by namespace with no selection', () => {
    expect(levelOf(top)).toBe('namespace');
    expect(levelOf({ ...top, groupBy: 'workload' })).toBe('workload');
    expect(levelOf(inside('a'))).toBe('workload');
  });

  it('keeps every peer a workload when grouped by workload', () => {
    const g = buildGraph([flow('a/x', 'b/y', 'mtls')], { ...top, groupBy: 'workload' });
    expect(g.nodes.map(n => n.id)).toEqual(['a/x', 'b/y']);
  });

  it('replaces workloads by their app, and keeps those without the label', () => {
    const flows: Flow[] = [
      { ...flow('shop/web-v1', 'shop/db', 'mtls', 1), sourceApp: 'web', targetApp: 'db' },
      { ...flow('shop/web-v2', 'shop/db', 'mtls', 2), sourceApp: 'web', targetApp: 'db' },
      { ...flow('shop/job', 'shop/db', 'mtls', 4), targetApp: 'db' },
    ];
    const g = buildGraph(flows, { ...inside('shop'), groupBy: 'app' });
    expect(g.nodes.map(n => n.id).sort()).toEqual(['shop/app=db', 'shop/app=web', 'shop/job']);
    expect(
      g.nodes
        .filter(n => n.app)
        .map(n => n.name)
        .sort()
    ).toEqual(['db', 'web']);
    expect(g.edges.find(e => e.id === 'shop/app=web>shop/app=db:mtls')?.rate).toBe(3);
  });

  it('keeps an unlabeled workload apart from an app of the same name', () => {
    const flows: Flow[] = [
      { ...flow('shop/web', 'shop/db', 'mtls', 1) },
      { ...flow('shop/web-v1', 'shop/db', 'mtls', 2), sourceApp: 'web' },
    ];
    const g = buildGraph(flows, { ...inside('shop'), groupBy: 'app' });
    const web = g.nodes.filter(n => n.name === 'web');
    expect(web.map(n => [n.id, n.app ?? false]).sort()).toEqual([
      ['shop/app=web', true],
      ['shop/web', false],
    ]);
    expect(g.edges.find(e => e.id === 'shop/web>shop/db:mtls')?.rate).toBe(1);
    expect(isApp('shop/app=web')).toBe(true);
    expect(isApp('shop/web')).toBe(false);
  });
});

describe('Fold > 10 peers', () => {
  const scraper = Array.from({ length: 12 }, (_, i) => flow('mon', `ns${i}`, 'mtls', 100));
  const folding = { ...top, foldOver: 10 };

  it('folds the peers of a busy node into one node per side', () => {
    const g = buildGraph(scraper, folding);
    expect(g.nodes.find(n => n.kind === 'fold')).toEqual({
      id: foldId('mon', 'out'),
      kind: 'fold',
      name: '12 namespaces',
      count: 12,
      foldOf: { node: 'mon', side: 'out', peers: expect.arrayContaining(['ns0', 'ns11']) },
    });
    expect(g.edges).toEqual([
      expect.objectContaining({ source: 'mon', target: foldId('mon', 'out'), rate: 1200 }),
    ]);
    expect(g.hidden).toEqual({ folded: 12, small: 0 });
  });

  it('leaves nodes at the limit alone, keeps peers others reach, opens on request', () => {
    expect(buildGraph(scraper.slice(0, 10), folding).nodes).toHaveLength(11);
    const kept = buildGraph([...scraper, flow('ns0', 'web', 'mtls')], folding);
    expect(kept.nodes.map(n => n.id)).toEqual(expect.arrayContaining(['ns0', 'web']));
    const opened = buildGraph(scraper, {
      ...folding,
      unfolded: new Set([foldId('mon', 'out')]),
    });
    expect(opened.edges).toHaveLength(12);
    expect(opened.hidden.folded).toBe(0);
  });

  it('never folds the workloads of the selected namespaces', () => {
    const flows = Array.from({ length: 12 }, (_, i) => flow('mon/agent', `shop/w${i}`, 'mtls'));
    const g = buildGraph(flows, { ...inside('shop'), foldOver: 10 });
    expect(g.nodes.some(n => n.kind === 'fold')).toBe(false);
  });
});

describe('Hide < 1%', () => {
  it('hides flows small for both their ends, and counts them', () => {
    const g = buildGraph(
      [flow('a', 'b', 'mtls', 10), flow('a', 'c', 'mtls', 5000), flow('x', 'c', 'mtls', 5000)],
      { ...top, minShare: 0.01 }
    );
    // a>b is 0.2 % of what a sends but all that b receives: it stays.
    expect(g.edges.map(e => e.id).sort()).toEqual(['a>b:mtls', 'a>c:mtls', 'x>c:mtls']);
    expect(g.hidden).toEqual({ folded: 0, small: 0 });
    const h = buildGraph(
      [flow('a', 'c', 'mtls', 10), flow('a', 'b', 'mtls', 5000), flow('x', 'c', 'mtls', 5000)],
      { ...top, minShare: 0.01 }
    );
    expect(h.edges.map(e => e.id).sort()).toEqual(['a>b:mtls', 'x>c:mtls']);
    expect(h.hidden).toEqual({ folded: 0, small: 1 });
  });
});

describe('nodeTraffic', () => {
  const flows: Flow[] = [
    flow('a/x', 'b/y', 'mtls', 5),
    flow('a/x', 'b/y', 'no-mtls', 1),
    flow('c/z', 'b/y', 'mtls', 2),
    flow('b/y', OUTSIDE_OUT, 'no-mtls', 3),
  ];
  const wl = { ...top, groupBy: 'workload' as const };
  const node = (g: ReturnType<typeof buildGraph>, id: string) => g.nodes.find(n => n.id === id)!;

  it('lists In and Out peer by peer and security, biggest first, with totals', () => {
    const t = nodeTraffic(flows, wl, node(buildGraph(flows, wl), 'b/y'));
    expect(t.in).toEqual([
      { peer: 'a/x', kind: 'mtls', rate: 5 },
      { peer: 'c/z', kind: 'mtls', rate: 2 },
      { peer: 'a/x', kind: 'no-mtls', rate: 1 },
    ]);
    expect(t.out).toEqual([{ peer: OUTSIDE_OUT, kind: 'no-mtls', rate: 3 }]);
    expect([t.inRate, t.outRate]).toEqual([8, 3]);
  });

  it('follows the security chips, and keeps flows that Hide leaves out', () => {
    const mtlsOnly = { ...wl, kinds: new Set<EdgeKind>(['mtls']) };
    const t = nodeTraffic(flows, mtlsOnly, node(buildGraph(flows, wl), 'b/y'));
    expect(t.in.map(r => r.kind)).toEqual(['mtls', 'mtls']);
    const hiding = { ...wl, minShare: 0.2 };
    const g = buildGraph(flows, hiding);
    expect(g.edges.map(e => e.id)).not.toContain('a/x>b/y:no-mtls');
    expect(nodeTraffic(flows, hiding, node(g, 'b/y')).in).toHaveLength(3);
  });

  it('names the workloads behind an app node', () => {
    const apps: Flow[] = [
      { ...flow('shop/web-v1', 'shop/db', 'mtls'), sourceApp: 'web' },
      { ...flow('shop/web-v2', 'shop/db', 'mtls'), sourceApp: 'web' },
    ];
    const view = { ...inside('shop'), groupBy: 'app' as const };
    const t = nodeTraffic(apps, view, node(buildGraph(apps, view), 'shop/app=web'));
    expect(t.workloads).toEqual(['shop/web-v1', 'shop/web-v2']);
    expect(t.out).toEqual([{ peer: 'shop/db', kind: 'mtls', rate: 2 }]);
  });

  it('gives a fold node the peers it holds, with what they exchange', () => {
    const scraper = Array.from({ length: 12 }, (_, i) => flow('mon', `ns${i}`, 'mtls', i));
    const view = { ...top, foldOver: 10 };
    const t = nodeTraffic(scraper, view, node(buildGraph(scraper, view), foldId('mon', 'out')));
    expect(t.out).toHaveLength(12);
    expect(t.out[0]).toEqual({ peer: 'ns11', kind: 'mtls', rate: 11 });
    expect(t.in).toEqual([]);
  });
});

describe('edgeFlows', () => {
  it('lists the workload pairs a namespace edge stands for', () => {
    const flows = [flow('b/x', 'shop/web', 'mtls', 1), flow('b/y', 'shop/web', 'mtls', 4)];
    const view = inside('shop');
    const g = buildGraph(flows, view);
    const edge = g.edges.find(e => e.id === 'b>shop/web:mtls')!;
    expect(edgeFlows(flows, view, g, edge)).toEqual([
      { source: 'b/y', target: 'shop/web', kind: 'mtls', rate: 4 },
      { source: 'b/x', target: 'shop/web', kind: 'mtls', rate: 1 },
    ]);
  });

  it('lists the folded flows of a fold edge, of its security only', () => {
    const flows = [
      ...Array.from({ length: 12 }, (_, i) => flow('mon', `ns${i}`, 'mtls')),
      flow('mon', 'ns0', 'no-mtls'),
    ];
    const view = { ...top, foldOver: 10 };
    const g = buildGraph(flows, view);
    const edge = g.edges.find(e => e.id === `mon>${foldId('mon', 'out')}:mtls`)!;
    const rows = edgeFlows(flows, view, g, edge);
    expect(rows).toHaveLength(12);
    expect(rows.every(r => r.kind === 'mtls' && r.source === 'mon')).toBe(true);
  });
});

describe('edgeFocus and drawnNode', () => {
  it('keeps the selected edge and its ends, and nothing for an edge no longer drawn', () => {
    const g = buildGraph([flow('a', 'b', 'mtls'), flow('c', 'd', 'mtls')], top);
    const f = edgeFocus(g, 'a>b:mtls')!;
    expect([...f.nodes].sort()).toEqual(['a', 'b']);
    expect([...f.edges]).toEqual(['a>b:mtls']);
    expect(edgeFocus(g, 'x>y:mtls')).toBeNull();
    expect(edgeFocus(g, null)).toBeNull();
  });

  it('finds a peer on the map, or the fold node holding it', () => {
    const flows = Array.from({ length: 12 }, (_, i) => flow('mon', `ns${i}`, 'mtls'));
    const g = buildGraph([...flows, flow('a', 'mon', 'mtls')], { ...top, foldOver: 10 });
    expect(drawnNode(g, 'a', 'mon')).toBe('a');
    expect(drawnNode(g, 'ns3', 'mon')).toBe(foldId('mon', 'out'));
    expect(drawnNode(g, 'gone', 'mon')).toBeNull();
  });
});

describe('findable', () => {
  const ids = (g: ReturnType<typeof buildGraph>) =>
    findable(g).map(f => [f.node.id, f.fold?.id ?? null]);

  it('lists the nodes drawn, and a folded peer once, by the fold node holding it', () => {
    const out = Array.from({ length: 12 }, (_, i) => flow('mon', `ns${i}`, 'mtls'));
    const into = Array.from({ length: 12 }, (_, i) => flow(`ns${i}`, 'db', 'mtls'));
    const g = buildGraph([...out, ...into, flow('a', 'mon', 'mtls')], {
      ...top,
      foldOver: 10,
    });
    const found = ids(g);
    expect(found.filter(([id]) => id === 'ns3')).toHaveLength(1);
    expect(found).toContainEqual(['a', null]);
    expect(found).toContainEqual(['mon', null]);
    expect(found.some(([id]) => id.startsWith('fold:'))).toBe(false);
    const ns3 = findable(g).find(f => f.node.id === 'ns3')!;
    expect(ns3.node).toEqual({ id: 'ns3', kind: 'namespace', name: 'ns3' });
    expect(g.nodes.some(n => n.id === ns3.fold!.id)).toBe(true);
    expect(ns3.fold!.foldOf!.peers).toContain('ns3');
    // Its fold opened, the node is drawn.
    const opened = buildGraph([...out, ...into, flow('a', 'mon', 'mtls')], {
      ...top,
      foldOver: 10,
      unfolded: new Set([ns3.fold!.id]),
    });
    expect(opened.nodes.some(n => n.id === 'ns3')).toBe(true);
  });

  it('names a folded workload or app as the map does', () => {
    const flows = Array.from({ length: 12 }, (_, i) => ({
      ...flow('mon/agent', `ns${i}/w`, 'mtls'),
      targetApp: 'shop',
    }));
    const g = buildGraph(flows, { ...top, groupBy: 'app', foldOver: 10 });
    const found = findable(g).find(f => f.fold)!.node;
    expect(found).toEqual(expect.objectContaining({ kind: 'workload', name: 'shop', app: true }));
  });
});

describe('focusGraph and walkTo', () => {
  // a -> b -> c -> d, and a -> e
  const chain = () =>
    buildGraph(
      [
        flow('a', 'b', 'mtls'),
        flow('b', 'c', 'mtls'),
        flow('c', 'd', 'mtls'),
        flow('a', 'e', 'no-mtls'),
      ],
      top
    );

  it('keeps only the selection and its peers, and what the whole map hides', () => {
    const g = chain();
    const f = focusGraph(g, neighbourhood(g, 'b'));
    expect(f.nodes.map(n => n.id).sort()).toEqual(['a', 'b', 'c']);
    expect(f.edges.map(e => e.id).sort()).toEqual(['a>b:mtls', 'b>c:mtls']);
    expect(f.hidden).toBe(g.hidden);
  });

  it('draws the whole map when nothing is selected', () => {
    const g = chain();
    expect(focusGraph(g, null)).toBe(g);
  });

  it('walks on to a peer, back along the trail, or starts again off it', () => {
    const g = chain();
    expect(walkTo([], 'a', g)).toEqual(['a']);
    expect(walkTo(['a'], 'b', g)).toEqual(['a', 'b']);
    expect(walkTo(['a', 'b'], 'c', g)).toEqual(['a', 'b', 'c']);
    // Against the flow too: a peer is a peer whichever way the bytes go.
    expect(walkTo(['c'], 'b', g)).toEqual(['c', 'b']);
    expect(walkTo(['a', 'b', 'c'], 'a', g)).toEqual(['a']);
    expect(walkTo(['a', 'b', 'c'], 'e', g)).toEqual(['e']);
  });
});

describe('historyTarget', () => {
  it('reads a namespace, a workload or an app, and nothing for fold or outside nodes', () => {
    const flows: Flow[] = [
      { ...flow('shop/web-v1', 'shop/db', 'mtls'), sourceApp: 'web' },
      flow('mon', OUTSIDE_OUT, 'mtls'),
    ];
    const view = { ...inside('shop'), groupBy: 'app' as const };
    const apps = buildGraph(flows, view);
    const byId = (g: ReturnType<typeof buildGraph>, id: string) => g.nodes.find(n => n.id === id)!;
    const at = (id: string) => historyTarget(byId(apps, id), view);
    expect(at('shop/app=web')).toEqual({ namespace: 'shop', app: 'web' });
    expect(at('shop/db')).toEqual({ namespace: 'shop', workload: 'db' });
    expect(at(OUTSIDE_OUT)).toBeNull();
    const fold = { id: foldId('a', 'in'), kind: 'fold' as const, name: '12 peers' };
    expect(historyTarget(fold, view)).toBeNull();
  });

  it('keeps a node outside the selected namespaces to its traffic with them', () => {
    const view = { ...inside('shop', 'pay'), groupBy: 'workload' as const };
    const g = buildGraph([flow('shop/web', 'mon/api', 'mtls')], view);
    const api = g.nodes.find(n => n.id === 'mon/api')!;
    expect(historyTarget(api, view)).toEqual({
      namespace: 'mon',
      workload: 'api',
      peers: ['pay', 'shop'],
    });
    const byNs = inside('shop');
    const mon = buildGraph([flow('shop/web', 'mon/api', 'mtls')], byNs).nodes.find(
      n => n.id === 'mon'
    )!;
    expect(historyTarget(mon, byNs)).toEqual({ namespace: 'mon', peers: ['shop'] });
    const all = buildGraph([flow('shop', 'mon', 'mtls')], top);
    expect(historyTarget(all.nodes.find(n => n.id === 'mon')!, top)).toEqual({ namespace: 'mon' });
  });
});

describe('an opened namespace', () => {
  const flows: Flow[] = [
    flow('shop/web', 'shop/db', 'mtls', 9),
    flow('shop/web', 'b/api', 'mtls', 2),
    flow('c/job', 'shop/db', 'no-mtls', 1),
    flow('shop/cron', 'shop/db', 'mtls', 4),
  ];
  const view = inside('shop');
  const g = buildGraph(flows, view);

  it('stands for its workloads, and is not one when drawn as a node', () => {
    expect(openedNamespace(g, 'shop')).toEqual({
      id: 'shop',
      kind: 'namespace',
      name: 'shop',
      count: 3,
      opened: true,
    });
    expect(openedNamespace(g, 'b')).toBeNull();
    expect(openedNamespace(g, 'nowhere')).toBeNull();
  });

  it('counts what crosses its border, and lists all its workloads', () => {
    const t = nodeTraffic(flows, view, openedNamespace(g, 'shop')!);
    expect(t.in).toEqual([{ peer: 'c', kind: 'no-mtls', rate: 1 }]);
    expect(t.out).toEqual([{ peer: 'b', kind: 'mtls', rate: 2 }]);
    expect(t.workloads).toEqual(['shop/cron', 'shop/db', 'shop/web']);
  });

  it('keeps its workloads and their peers when selected', () => {
    const n = neighbourhood(g, 'shop')!;
    expect([...n.nodes].sort()).toEqual(['b', 'c', 'shop/cron', 'shop/db', 'shop/web']);
    expect(n.edges.size).toBe(g.edges.length);
  });
});

describe('bySecurity', () => {
  it('sums rows per security, every security always there', () => {
    const rows = [
      { kind: 'mtls' as const, rate: 2 },
      { kind: 'mtls' as const, rate: 3 },
      { kind: 'unknown' as const, rate: 4 },
    ];
    expect(bySecurity(rows)).toEqual({ mtls: 5, 'no-mtls': 0, unknown: 4 });
  });
});

describe('nodeTotals', () => {
  const wl = { ...top, groupBy: 'workload' as const };

  it('counts what the panel counts, flows Hide and Fold leave out included', () => {
    const flows: Flow[] = [
      flow('a/x', 'b/y', 'mtls', 100),
      flow('a/x', 'b/y', 'no-mtls', 0.5),
      flow('b/y', OUTSIDE_OUT, 'unknown', 3),
    ];
    const hiding = { ...wl, minShare: 0.01 };
    const g = buildGraph(flows, hiding);
    expect(g.edges.map(e => e.id)).not.toContain('a/x>b/y:no-mtls');
    const t = nodeTotals(flows, hiding, g.nodes).get('b/y')!;
    expect(t).toEqual({
      inRate: 100.5,
      outRate: 3,
      security: { mtls: 100, 'no-mtls': 0.5, unknown: 3 },
    });
  });

  // One pass for all nodes, against the panel's count node by node.
  it('agrees with the panel on every node, folds and apps included', () => {
    const flows: Flow[] = [
      ...Array.from({ length: 12 }, (_, i) => flow('a/x', `c/p${i}`, 'mtls', i + 1)),
      ...Array.from({ length: 12 }, (_, i) => flow(`d/q${i}`, 'a/x', 'no-mtls', 2)),
      { ...flow('shop/web-v1', 'shop/db', 'unknown', 4), sourceApp: 'web' },
      { ...flow('shop/web-v2', 'shop/db', 'mtls', 1), sourceApp: 'web' },
      flow(OUTSIDE_IN, 'a/x', 'no-mtls', 5),
      flow('a/x', 'a/x', 'mtls', 9),
    ];
    const views: GraphView[] = [
      { ...wl, foldOver: 10 },
      { ...top, groupBy: 'app', foldOver: 10 },
      { ...inside('a'), foldOver: 10 },
      top,
    ];
    for (const view of views) {
      const g = buildGraph(flows, view);
      const totals = nodeTotals(flows, view, g.nodes);
      for (const n of g.nodes) {
        const panel = nodeTraffic(flows, view, n);
        expect(totals.get(n.id), n.id).toEqual({
          inRate: panel.inRate,
          outRate: panel.outRate,
          security: bySecurity([...panel.in, ...panel.out]),
        });
      }
    }
  });

  it('gives a fold node the side it holds only', () => {
    const flows: Flow[] = Array.from({ length: 12 }, (_, i) => flow('a/x', `c/p${i}`, 'mtls', 1));
    const folding = { ...wl, foldOver: 10 };
    const g = buildGraph(flows, folding);
    const t = nodeTotals(flows, folding, g.nodes).get(foldId('a/x', 'out'))!;
    expect([t.inRate, t.outRate]).toEqual([0, 12]);
  });

  it('follows the security chips', () => {
    const flows: Flow[] = [flow('a/x', 'b/y', 'mtls', 2), flow('a/x', 'b/y', 'no-mtls', 1)];
    const mtlsOnly = { ...wl, kinds: new Set<EdgeKind>(['mtls']) };
    const g = buildGraph(flows, mtlsOnly);
    expect(nodeTotals(flows, mtlsOnly, g.nodes).get('b/y')!.security).toEqual({
      mtls: 2,
      'no-mtls': 0,
      unknown: 0,
    });
  });

  // Random flows with fractional rates, in every grouping, with folds, Hide and chips, so
  // a rule changed on one side shows on the other.
  it('agrees with the panel on random graphs', () => {
    let seed = 11;
    const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    const kinds: Flow['security'][] = ['mtls', 'no-mtls', 'unknown'];
    const peer = () => `n${Math.floor(rnd() * 4)}/w${Math.floor(rnd() * 6)}`;
    for (let run = 0; run < 40; run++) {
      const flows: Flow[] = Array.from({ length: 5 + Math.floor(rnd() * 40) }, () => {
        const f = flow(
          rnd() < 0.1 ? OUTSIDE_IN : peer(),
          peer(),
          kinds[Math.floor(rnd() * 3)],
          rnd() * 1000
        );
        return rnd() < 0.3 ? { ...f, sourceApp: `app${Math.floor(rnd() * 2)}` } : f;
      });
      const shown = new Set(kinds.filter(() => rnd() < 0.8));
      const views: GraphView[] = [
        { ...top, kinds: shown, foldOver: 3 },
        { ...top, groupBy: 'app', foldOver: 3, minShare: 0.05 },
        { ...inside('n0', 'n1'), kinds: shown, foldOver: 3, minShare: 0.05 },
        inside('n2'),
      ];
      for (const view of views) {
        const g = buildGraph(flows, view);
        const totals = nodeTotals(flows, view, g.nodes);
        for (const n of g.nodes) {
          const panel = nodeTraffic(flows, view, n);
          const t = totals.get(n.id)!;
          const want = bySecurity([...panel.in, ...panel.out]);
          expect(t.inRate, n.id).toBeCloseTo(panel.inRate, 6);
          expect(t.outRate, n.id).toBeCloseTo(panel.outRate, 6);
          for (const k of kinds) expect(t.security[k], `${n.id} ${k}`).toBeCloseTo(want[k], 6);
        }
      }
    }
  });
});
