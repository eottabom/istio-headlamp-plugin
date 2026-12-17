// @vitest-environment node
import dagre from '@dagrejs/dagre';
import { describe, expect, it, vi } from 'vitest';
import { buildGraph, EdgeKind, GraphView } from '../lib/trafficGraph';
import {
  ARROW,
  ARROW_MIN,
  arrowSize,
  Box,
  BOX_PAD,
  BOX_TITLE,
  drawRoute,
  edgePath,
  edgeWidth,
  groupId,
  LABEL_H,
  LABEL_W,
  layoutGraph,
  NODE_H,
  NODE_W,
  Point,
  Route,
} from '../lib/trafficLayout';
import { Flow, OUTSIDE_IN } from '../lib/trafficParse';

const inside = (...ns: string[]): GraphView => ({
  namespaces: new Set(ns),
  kinds: new Set<EdgeKind>(['mtls', 'no-mtls']),
});
const flow = (source: string, target: string, security: Flow['security'] = 'mtls'): Flow => ({
  source,
  target,
  security,
  bytesPerSec: 1,
});
const overlap = (p: Box, q: Box) =>
  p.x < q.x + q.w && q.x < p.x + p.w && p.y < q.y + q.h && q.y < p.y + p.h;

/** Points along an SVG path of M, L and C commands. */
function sample(path: string) {
  const out: { x: number; y: number }[] = [];
  const cmds = [...path.matchAll(/([MLC])([^MLC]*)/g)];
  let cur = { x: 0, y: 0 };
  for (const [, c, args] of cmds) {
    const n = args.trim().split(/[ ,]+/).map(Number);
    if (c === 'C') {
      const steps = Math.ceil(Math.hypot(n[4] - cur.x, n[5] - cur.y) / 4);
      for (let i = 1; i <= steps; i++) {
        const t = i / steps;
        const k = [(1 - t) ** 3, 3 * (1 - t) ** 2 * t, 3 * (1 - t) * t * t, t ** 3];
        out.push({
          x: k[0] * cur.x + k[1] * n[0] + k[2] * n[2] + k[3] * n[4],
          y: k[0] * cur.y + k[1] * n[1] + k[2] * n[3] + k[3] * n[5],
        });
      }
      cur = { x: n[4], y: n[5] };
    } else {
      const next = { x: n[0], y: n[1] };
      if (c === 'L')
        for (let i = 1; i <= 8; i++)
          out.push({
            x: cur.x + ((next.x - cur.x) * i) / 8,
            y: cur.y + ((next.y - cur.y) * i) / 8,
          });
      else out.push(next);
      cur = next;
    }
  }
  return out;
}

/** Distance from `p` to the segment from `a` to `b`. */
function toSegment(p: Point, a: Point, b: Point) {
  const [dx, dy] = [b.x - a.x, b.y - a.y];
  const t = Math.max(
    0,
    Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / (dx * dx + dy * dy || 1))
  );
  return Math.hypot(p.x - a.x - t * dx, p.y - a.y - t * dy);
}

const inNode = (p: { x: number; y: number }, nodes: { x: number; y: number }[]) =>
  nodes.some(
    n => p.x > n.x + 1 && p.x < n.x + NODE_W - 1 && p.y > n.y + 1 && p.y < n.y + NODE_H - 1
  );

/** Graphs of up to 5 namespaces, some flows both with and without mTLS. */
function randomGraphs(runs: number, first = 7) {
  let seed = first;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  return Array.from({ length: runs }, () => {
    const ns = Array.from({ length: 2 + Math.floor(rnd() * 4) }, (_, i) => `n${i}`);
    const peer = () => `${ns[Math.floor(rnd() * ns.length)]}/w${Math.floor(rnd() * 5)}`;
    const flows = Array.from({ length: 3 + Math.floor(rnd() * 25) }, () =>
      rnd() < 0.1
        ? flow(OUTSIDE_IN, peer(), 'no-mtls')
        : flow(peer(), peer(), rnd() < 0.3 ? 'no-mtls' : 'mtls')
    );
    return buildGraph(flows, inside(...ns.slice(0, 1 + Math.floor(rnd() * ns.length))));
  });
}

/** 25 namespaces in a ring, each calling the next and one six on. */
function ringOfBoxes() {
  const at = (i: number, w: string) => `n${i % 25}/${w}`;
  return buildGraph(
    Array.from({ length: 25 }, (_, i) => [
      flow(at(i, 'a'), at(i, 'b')),
      flow(at(i, 'a'), at(i + 1, 'a')),
      flow(at(i, 'b'), at(i + 6, 'a')),
    ]).flat(),
    inside(...Array.from({ length: 25 }, (_, i) => `n${i}`))
  );
}

describe('namespace boxes', () => {
  // dagre once threw on this map, laid out with its boxes in one graph.
  it('lay out a map dagre once failed on', () => {
    const pairs = [
      ['ns0/w1', 'ns5/w0'],
      ['ns6/w2', 'ns4/w0'],
      ['ns6/w2', 'ns1/w0'],
      ['ns6/w2', 'ns2/w0'],
      ['ns6/w2', 'ns5/w2'],
      ['ns5/w0', 'ns4/w0'],
      ['ns5/w1', 'ns9/w0'],
      ['ns5/w1', 'ns1/w2'],
      ['ns5/w1', 'ns3/w1'],
      ['ns5/w1', 'ns8/w0'],
      ['ns5/w1', 'ns0/w2'],
      ['ns3/w0', 'ns7/w2'],
      ['ns0/w0', 'ns9/w0'],
      ['ns9/w0', 'ns6/w3'],
      ['ns9/w0', 'ns5/w2'],
      ['ns1/w0', 'ns1/w1'],
      ['ns1/w2', 'ns3/w1'],
      ['ns1/w2', 'ns8/w0'],
      ['ns7/w1', 'ns8/w0'],
      ['ns4/w1', 'ns0/w2'],
      ['ns4/w1', 'ns5/w2'],
      ['ns7/w0', 'ns0/w2'],
      ['ns7/w2', 'ns0/w2'],
    ];
    const g = buildGraph(
      pairs.map(([a, b]) => flow(a, b)),
      inside(...Array.from({ length: 10 }, (_, i) => `ns${i}`))
    );
    const { nodes, groups } = layoutGraph(g);
    expect(nodes.size).toBe(g.nodes.length);
    expect(groups.size).toBe(10);
  });

  it('are left out when dagre fails on the map, the map still drawn', () => {
    const g = buildGraph([flow('a/x', 'b/y'), flow('b/y', 'a/z')], inside('a', 'b'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const spy = vi.spyOn(dagre, 'layout').mockImplementationOnce(() => {
      throw new TypeError("Cannot read properties of undefined (reading 'dummy')");
    });
    try {
      const { nodes, groups } = layoutGraph(g);
      expect(nodes.size).toBe(3);
      expect(groups.size).toBe(0);
      expect(warn).toHaveBeenCalledOnce();
    } finally {
      spy.mockRestore();
      warn.mockRestore();
    }
  });

  it('hug their workloads, with room for the title', () => {
    const g = buildGraph(
      [flow('a/x', 'a/y'), flow('a/y', 'b/z'), flow(OUTSIDE_IN, 'a/x')],
      inside('a', 'b')
    );
    const { nodes, groups } = layoutGraph(g);
    const box = groups.get(groupId('a'))!;
    const members = ['a/x', 'a/y'].map(id => nodes.get(id)!);
    expect(Math.min(...members.map(p => p.x)) - box.x).toBe(BOX_PAD);
    expect(Math.min(...members.map(p => p.y)) - box.y).toBe(BOX_TITLE);
    expect(box.x + box.w - Math.max(...members.map(p => p.x + NODE_W))).toBe(BOX_PAD);
    expect(nodes.has(OUTSIDE_IN)).toBe(true);
    expect(groups.size).toBe(2);
  });

  // Boxes built from their workloads plus a margin used to overlap on such graphs.
  it('never overlap each other or a node of another namespace, on random graphs', () => {
    for (const g of randomGraphs(100, 1)) {
      const { nodes, groups } = layoutGraph(g);
      const boxes = [...groups.entries()];
      boxes.forEach(([, a], i) =>
        boxes.slice(i + 1).forEach(([, b]) => expect(overlap(a, b)).toBe(false))
      );
      for (const n of g.nodes) {
        const p = nodes.get(n.id)!;
        for (const [id, b] of boxes) {
          if (n.namespace && groupId(n.namespace) === id) continue;
          expect(overlap({ x: p.x, y: p.y, w: NODE_W, h: NODE_H }, b)).toBe(false);
        }
      }
    }
  });
});

describe('rows', () => {
  // dagre leaves room for the borders of namespace boxes between ranks, which made
  // the map twice as tall.
  it('stay close together, boxes or not', () => {
    const g = buildGraph([flow('a/x', 'b/y'), flow('b/y', 'c/z')], inside('a', 'b', 'c'));
    const { nodes } = layoutGraph(g);
    const ys = ['a/x', 'b/y', 'c/z'].map(id => nodes.get(id)!.y);
    expect(ys[1] - ys[0]).toBeLessThanOrEqual(NODE_H + 200);
    expect(ys[2] - ys[1]).toBeLessThanOrEqual(NODE_H + 200);
  });

  const rowsOf = (g: ReturnType<typeof buildGraph>) => {
    const { nodes } = layoutGraph(g);
    const ys = [...new Set([...nodes.values()].map(p => p.y))].sort((a, b) => a - b);
    return (id: string) => ys.indexOf(nodes.get(id)!.y);
  };

  // dagre drew up as few edges as it could, leaving a node below all its peers but one
  // and its other edges across most of the map.
  it('keep the edges of a map with loops short', () => {
    const w = (i: number) => `r/w${i % 50}`;
    const g = buildGraph(
      Array.from({ length: 50 }, (_, i) => [flow(w(i), w(i + 1)), flow(w(i), w(i + 7))]).flat(),
      inside('r')
    );
    const row = rowsOf(g);
    const spans = g.edges.map(e => Math.abs(row(e.target) - row(e.source)));
    expect(Math.max(...spans)).toBeLessThanOrEqual(3);
  });

  // dagre kept a column for each long edge in every row it passed, leaving half of a
  // wide map empty.
  it('pack a wide map from side to side, boxes kept apart', () => {
    const g = ringOfBoxes();
    const { nodes, groups } = layoutGraph(g);
    const ps = [...nodes.values()];
    const width = Math.max(...ps.map(p => p.x)) - Math.min(...ps.map(p => p.x)) + NODE_W;
    const widest = Math.max(
      ...[...new Set(ps.map(p => p.y))].map(y => ps.filter(p => p.y === y).length)
    );
    expect((widest * NODE_W) / width).toBeGreaterThan(0.6);
    const boxes = [...groups.entries()];
    boxes.forEach(([, a], i) =>
      boxes.slice(i + 1).forEach(([, b]) => expect(overlap(a, b)).toBe(false))
    );
    for (const n of g.nodes)
      for (const [id, b] of boxes)
        if (groupId(n.namespace!) !== id)
          expect(overlap({ ...nodes.get(n.id)!, w: NODE_W, h: NODE_H }, b)).toBe(false);
  });

  // Namespaces in the order of their workloads, so that boxes make no loop either.
  it('draw every edge down on a map without loops', () => {
    let seed = 3;
    const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    for (let run = 0; run < 20; run++) {
      const flows = Array.from({ length: 30 }, () => {
        const [a, b] = [rnd(), rnd()].map(x => Math.floor(x * 12));
        return a === b
          ? null
          : flow(
              `n${Math.floor(Math.min(a, b) / 4)}/w${Math.min(a, b)}`,
              `n${Math.floor(Math.max(a, b) / 4)}/w${Math.max(a, b)}`
            );
      }).filter((f): f is Flow => !!f);
      const g = buildGraph(flows, inside('n0', 'n1', 'n2'));
      const row = rowsOf(g);
      for (const e of g.edges) expect(row(e.target)).toBeGreaterThan(row(e.source));
    }
  });
});

describe('edgePath', () => {
  it('heads straight down out of the source and into the target, through its route', () => {
    const { path } = edgePath({ x: 0, y: 0 }, { x: 100, y: 400 }, [{ x: 50, y: 200 }]);
    expect(path).toBe('M 0,0 C 0,100 33.3,133.3 50,200 C 66.7,266.7 100,300 100,400');
  });

  it('never goes past its route, so no bumps where it turns', () => {
    const { path } = edgePath({ x: 0, y: 0 }, { x: 0, y: 600 }, [
      { x: 200, y: 200 },
      { x: -200, y: 400 },
    ]);
    const xs = sample(path).map(p => p.x);
    expect(Math.max(...xs)).toBeLessThanOrEqual(200);
    expect(Math.min(...xs)).toBeGreaterThanOrEqual(-200);
  });

  // A backward edge used to turn round below its source and above its target, square.
  it('climbs out of the side of its source and into the side of its target, leaning', () => {
    const { path } = edgePath(
      { x: 0, y: 400 },
      { x: 9, y: 9 },
      [
        { x: 40, y: 300 },
        { x: 40, y: 100 },
      ],
      [1, -1]
    );
    expect(path.startsWith('M 0,400 C 33.3,366.7')).toBe(true);
    const pts = sample(path);
    pts.slice(1).forEach((p, i) => expect(p.y).toBeLessThan(pts[i].y));
    for (const p of pts.slice(1)) expect(p.x).toBeGreaterThan(0);
  });
});

/** The path of an edge, as TrafficEdgeView draws it. */
function drawn(
  layout: ReturnType<typeof layoutGraph>,
  e: { id: string; source: string; target: string }
) {
  return drawRoute(layout.edges.get(e.id)!).path;
}

/** x where a drawn path first crosses a height, if it does. */
function crossing(points: { x: number; y: number }[], y: number) {
  for (let i = 1; i < points.length; i++) {
    const [a, b] = [points[i - 1], points[i]];
    if ((a.y - y) * (b.y - y) <= 0 && a.y !== b.y)
      return a.x + ((b.x - a.x) * (y - a.y)) / (b.y - a.y);
  }
  return undefined;
}

const labelsOverlap = (p: { x: number; y: number }, q: { x: number; y: number }) =>
  Math.abs(p.x - q.x) < LABEL_W && Math.abs(p.y - q.y) < LABEL_H;

describe('edge routes', () => {
  // Edges used to cut across the nodes dagre had routed them around, and edges drawn
  // backwards across both their ends.
  it('keep edges out of every node, either way, on random graphs', () => {
    const hits: string[] = [];
    for (const g of randomGraphs(60)) {
      const layout = layoutGraph(g);
      const all = [...layout.nodes.values()];
      for (const e of g.edges)
        if (sample(drawn(layout, e)).some(p => inNode(p, all))) hits.push(e.id);
    }
    expect(hits).toEqual([]);
  });

  it('come back up beside their ends when two workloads call each other', () => {
    const g = buildGraph(
      [flow('a/x', 'a/y'), flow('a/y', 'a/x'), flow('a/y', 'a/x', 'no-mtls')],
      inside('a')
    );
    const layout = layoutGraph(g);
    const all = [...layout.nodes.values()];
    expect(all[0].x).toBe(all[1].x);
    for (const e of g.edges)
      expect(sample(drawn(layout, e)).filter(p => inNode(p, all))).toEqual([]);
    const [p, q] = g.edges.filter(e => e.source === 'a/y').map(e => layout.edges.get(e.id)!.label);
    expect(labelsOverlap(p, q)).toBe(false);
  });

  // A box spans the rows between its first and last workload, rows without one too.
  // Only a box over both ends' rows, with the ends on either side, cannot be gone round.
  it('go round the boxes of other namespaces where they can, on random graphs', () => {
    const hits: string[] = [];
    for (const g of randomGraphs(60)) {
      const layout = layoutGraph(g);
      const box = (id: string) => groupId(g.nodes.find(n => n.id === id)!.namespace ?? '');
      for (const e of g.edges) {
        const [s, t] = [layout.nodes.get(e.source)!, layout.nodes.get(e.target)!];
        const pts = sample(drawn(layout, e));
        for (const [id, b] of layout.groups) {
          if (id === box(e.source) || id === box(e.target)) continue;
          const over = (y: number) => b.y < y + NODE_H && b.y + b.h > y;
          const side = (n: { x: number }) => n.x + NODE_W / 2 < b.x + b.w / 2;
          if (over(s.y) && over(t.y) && side(s) !== side(t)) continue;
          const inBox = (p: { x: number; y: number }) =>
            p.x > b.x + 1 && p.x < b.x + b.w - 1 && p.y > b.y + 1 && p.y < b.y + b.h - 1;
          if (pts.some(inBox)) hits.push(`${e.id} ${id}`);
        }
      }
    }
    expect(hits).toEqual([]);
  });

  // Laid out a workload at a time, boxes stood side by side over the same rows, with
  // no way between them for the edges between boxes further apart.
  /** The edges drawn through the box of a namespace neither end is in. */
  const throughBoxes = (g: ReturnType<typeof buildGraph>) => {
    const layout = layoutGraph(g);
    // Laid out without boxes, nothing would pass through one.
    expect(layout.groups.size).toBe(new Set(g.nodes.map(n => n.namespace)).size);
    const box = (id: string) => groupId(g.nodes.find(n => n.id === id)!.namespace!);
    return g.edges.flatMap(e => {
      const pts = sample(drawn(layout, e));
      return [...layout.groups]
        .filter(
          ([id, b]) =>
            id !== box(e.source) &&
            id !== box(e.target) &&
            pts.some(
              p => p.x > b.x + 1 && p.x < b.x + b.w - 1 && p.y > b.y + 1 && p.y < b.y + b.h - 1
            )
        )
        .map(([id]) => `${e.id} ${id}`);
    });
  };

  it('pass between the boxes of a map of many namespaces, not through them', () => {
    expect(throughBoxes(ringOfBoxes())).toEqual([]);
  });

  // Workloads calling down, namespaces calling each other: a/web calls b/api, and
  // b/worker a/cache.
  it('pass between the boxes of namespaces that call each other, on random graphs', () => {
    let seed = 5;
    const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    for (let run = 0; run < 30; run++) {
      const ids = Array.from({ length: 16 }, (_, i) => `n${Math.floor(rnd() * 6)}/w${i}`);
      const flows = ids.flatMap((a, i) =>
        ids.slice(i + 1).flatMap(b => (rnd() < 0.15 ? [flow(a, b)] : []))
      );
      const g = buildGraph(flows, inside(...ids.map(id => id.split('/')[0])));
      expect(throughBoxes(g)).toEqual([]);
    }
  });

  // A box laid out on its own packed its workloads as close as its own edges let it,
  // and an edge to another box squeezed past them.
  it('keep room beside the workloads of a box for its edges to other boxes', () => {
    const g = buildGraph(
      [
        flow('a/x', 'a/p'),
        flow('a/x', 'a/q'),
        flow('a/x', 'b/y'),
        flow('a/x', 'b/z'),
        flow('a/p', 'b/y'),
      ],
      inside('a', 'b')
    );
    const layout = layoutGraph(g);
    for (const e of g.edges)
      for (const p of sample(drawn(layout, e)))
        for (const [id, n] of layout.nodes)
          if (id !== e.source && id !== e.target && p.y > n.y && p.y < n.y + NODE_H)
            // The margin kept beside a node, give or take the sampling.
            expect(Math.max(n.x - p.x, p.x - n.x - NODE_W)).toBeGreaterThan(19);
  });

  // Lanes pushed past the side of a gap were clamped back onto each other.
  it('never pass a row at the same place as another edge, on random graphs', () => {
    const same: string[] = [];
    for (const g of randomGraphs(60)) {
      const layout = layoutGraph(g);
      const paths = g.edges.map(e => ({
        id: e.id,
        points: sample(drawn(layout, e)),
        ends: [layout.edges.get(e.id)!.from.y, layout.edges.get(e.id)!.tip.y],
      }));
      for (const top of new Set([...layout.nodes.values()].map(n => n.y))) {
        // Edges drawn backwards end on the side of a node, those leaving at one point.
        const list = paths
          .filter(({ ends }) => ends.every(y => y <= top || y >= top + NODE_H))
          .map(({ id, points }) => ({ id, x: crossing(points, top + NODE_H / 2) }))
          .filter((c): c is { id: string; x: number } => c.x !== undefined);
        list.forEach((a, i) =>
          list.slice(i + 1).forEach(b => Math.abs(a.x - b.x) < 1 && same.push(`${a.id} ${b.id}`))
        );
      }
    }
    expect(same).toEqual([]);
  });

  // Rates show on the edges of the selected node: those of one node must not cover
  // each other, nor any node.
  it('show the rates of each node apart and off the nodes and titles, on random graphs', () => {
    const bad: string[] = [];
    for (const g of randomGraphs(60)) {
      const layout = layoutGraph(g);
      const all = [...layout.nodes.values()];
      const label = (id: string) => layout.edges.get(id)!.label;
      for (const n of g.nodes) {
        const mine = g.edges.filter(e => e.source === n.id || e.target === n.id).map(e => e.id);
        mine.forEach((a, i) =>
          mine.slice(i + 1).forEach(b => labelsOverlap(label(a), label(b)) && bad.push(`${a} ${b}`))
        );
      }
      for (const e of g.edges) {
        const p = label(e.id);
        const on = all.some(
          c =>
            Math.abs(p.x - c.x - NODE_W / 2) < (LABEL_W + NODE_W) / 2 &&
            Math.abs(p.y - c.y - NODE_H / 2) < (LABEL_H + NODE_H) / 2
        );
        if (on) bad.push(e.id);
        // Namespace titles are drawn above the rates.
        const titles = [...layout.groups.values()].map(b => ({ ...b, h: BOX_TITLE }));
        const box = { x: p.x - LABEL_W / 2, y: p.y - LABEL_H / 2, w: LABEL_W, h: LABEL_H };
        if (titles.some(t => overlap(box, t))) bad.push(`${e.id} title`);
      }
    }
    expect(bad).toEqual([]);
  });

  // Each edge used to bow out on its own, so long edges bunched up and crossed.
  it('pass a row side by side, a lane apart and clear of its nodes', () => {
    const g = buildGraph(
      [flow('a/x', 'a/y'), flow('a/y', 'a/z'), flow('a/x', 'a/z'), flow('a/x', 'a/z', 'no-mtls')],
      inside('a')
    );
    const layout = layoutGraph(g);
    const y = layout.nodes.get('a/y')!;
    const long = g.edges.filter(e => e.source === 'a/x' && e.target === 'a/z');
    const [p, q] = long.map(e => crossing(sample(drawn(layout, e)), y.y + NODE_H / 2)!);
    // In a shared gap each keeps to its lane, give or take a quarter of a lane.
    expect(Math.abs(p - q)).toBeGreaterThanOrEqual(5);
    for (const v of [p, q]) expect(v < y.x - 19 || v > y.x + NODE_W + 19).toBe(true);
  });

  // On this graph an earlier curve cut the corner of a node.
  it('stay clear of the nodes on a graph where a curve once cut a corner', () => {
    const pairs = [
      ['n4/w1', 'n3/w4'],
      ['n3/w0', 'n3/w0'],
      ['n3/w0', 'n3/w3'],
      ['n0/w1', 'n2/w3'],
      ['n4/w4', 'n4/w2'],
      ['n1/w3', 'n0/w0'],
      ['n1/w3', 'n3/w3'],
      ['n4/w1', 'n2/w0'],
      ['n0/w1', 'n1/w1'],
      ['n4/w1', 'n1/w0'],
      ['n4/w4', 'n3/w1'],
      ['n4/w0', 'n3/w1'],
      ['n4/w0', 'n0/w3'],
      ['n0/w0', 'n3/w0'],
      ['n2/w4', 'n1/w1'],
    ];
    const g = buildGraph(
      pairs.map(([s, t]) => flow(s, t)),
      inside('n0', 'n1', 'n2', 'n3', 'n4')
    );
    const layout = layoutGraph(g);
    const all = [...layout.nodes.values()];
    const hits = g.edges
      .filter(e => layout.nodes.get(e.target)!.y > layout.nodes.get(e.source)!.y)
      .flatMap(e => sample(drawn(layout, e)).filter(p => inNode(p, all)));
    expect(hits).toEqual([]);
  });

  // They used to share one point, and so one arrowhead.
  it('arrive apart on a node, on its edge, their arrowheads apart', () => {
    const fanIn = buildGraph(
      Array.from({ length: 11 }, (_, i) => [
        flow(`b/w${i}`, 'a/x'),
        flow(`b/w${i}`, 'a/x', 'no-mtls'),
      ]).flat(),
      inside('a', 'b')
    );
    expect(fanIn.edges.length).toBe(22);
    for (const g of [fanIn, ...randomGraphs(20)]) {
      const { nodes, edges } = layoutGraph(g);
      const byNode = new Map<string, Route[]>();
      for (const e of g.edges)
        byNode.set(e.target, [...(byNode.get(e.target) ?? []), edges.get(e.id)!]);
      for (const [id, routes] of byNode) {
        const n = nodes.get(id)!;
        for (const { tip } of routes) {
          const onTop = tip.y === n.y && tip.x > n.x && tip.x < n.x + NODE_W;
          const onSide = (tip.x === n.x || tip.x === n.x + NODE_W) && tip.y > n.y;
          expect(onTop || (onSide && tip.y < n.y + NODE_H)).toBe(true);
        }
        // Across the way they point: with its stroke an arrowhead is a pixel wider
        // than `arrow`.
        routes.forEach((r, i) =>
          routes.slice(i + 1).forEach(q => {
            const n2 = Math.hypot(1, r.ends[1]);
            const d = { x: r.ends[1] / n2, y: (r.tip.y > r.from.y ? 1 : -1) / n2 };
            const v = { x: q.tip.x - r.tip.x, y: q.tip.y - r.tip.y };
            const apart = Math.abs(v.x * d.y - v.y * d.x);
            const same = q.tip.y === r.tip.y || q.tip.x === r.tip.x;
            if (same) expect(apart).toBeGreaterThan(Math.max(r.arrow, q.arrow) + 1);
          })
        );
      }
    }
    expect(layoutGraph(fanIn).edges.values().next().value!.arrow).toBeLessThan(ARROW);
    // However many arrive, an arrowhead stays big enough to show the way traffic goes.
    const crowd = buildGraph(
      Array.from({ length: 60 }, (_, i) => [
        flow(`b/w${i}`, 'a/x'),
        flow(`b/w${i}`, 'a/x', 'no-mtls'),
      ]).flat(),
      inside('a', 'b')
    );
    for (const r of layoutGraph(crowd).edges.values()) expect(r.arrow).toBe(ARROW_MIN);
  });

  it('go straight where nothing is in the way', () => {
    const g = buildGraph([flow('a/x', 'a/y')], inside('a'));
    const r = layoutGraph(g).edges.get(g.edges[0].id)!;
    expect(r.via).toEqual([]);
    const slope = (r.tip.x - r.from.x) / (r.tip.y - r.from.y);
    expect(r.ends).toEqual([slope, slope]);
    // Every point of the line on the line from its source to its tip.
    for (const p of sample(drawRoute(r).path))
      expect(Math.abs(r.from.x + slope * (p.y - r.from.y) - p.x)).toBeLessThan(0.2);
  });

  it('keep their route round a node a straight line would cross', () => {
    const g = buildGraph([flow('a/x', 'a/y'), flow('a/y', 'a/z'), flow('a/x', 'a/z')], inside('a'));
    const layout = layoutGraph(g);
    const [x, y, z] = ['a/x', 'a/y', 'a/z'].map(id => layout.nodes.get(id)!);
    expect(x.y < y.y && y.y < z.y).toBe(true);
    const r = layout.edges.get('a/x>a/z:mtls')!;
    const at = (py: number) =>
      r.from.x + ((r.tip.x - r.from.x) * (py - r.from.y)) / (r.tip.y - r.from.y);
    const midY = y.y + NODE_H / 2;
    // The straight line would pass through the node between, or within 14 px of it.
    expect(at(midY) > y.x - 14 && at(midY) < y.x + NODE_W + 14).toBe(true);
    expect(r.via.length).toBeGreaterThan(0);
    expect(sample(drawRoute(r).path).some(p => inNode(p, [y]))).toBe(false);
  });

  // Edges drawn backwards used to turn square below their source and above their target.
  it('come back up out of the side of a node and into the side of another', () => {
    const g = buildGraph(
      [flow('a/x', 'a/y'), flow('a/y', 'a/z'), flow('a/z', 'a/x'), flow('a/y', 'a/x')],
      inside('a')
    );
    const layout = layoutGraph(g);
    let back = 0;
    for (const e of g.edges) {
      const r = layout.edges.get(e.id)!;
      if (r.tip.y > r.from.y) continue;
      back++;
      const [s, t] = [layout.nodes.get(e.source)!, layout.nodes.get(e.target)!];
      expect([s.x, s.x + NODE_W]).toContain(r.from.x);
      expect([t.x, t.x + NODE_W]).toContain(r.tip.x);
      // It only ever climbs.
      const pts = sample(drawRoute(r).path);
      pts.slice(1).forEach((p, i) => expect(p.y).toBeLessThanOrEqual(pts[i].y + 0.01));
    }
    // As few as can be: drawing x -> y back breaks both loops.
    expect(back).toBe(1);
  });

  // The line drawn is the line the layout kept clear of nodes and boxes: its curve ends
  // at the route's base, then runs straight into the arrowhead.
  it('draw the curve the layout checked, on random graphs', () => {
    for (const g of randomGraphs(30)) {
      const layout = layoutGraph(g);
      for (const e of g.edges) {
        const r = layout.edges.get(e.id)!;
        const cmds = [...drawRoute(r).path.matchAll(/[MLC][^MLC]*/g)].map(m => m[0]);
        const end = cmds[cmds.length - 2].trim().split(/[ ,]+/).slice(-2).map(Number);
        expect(end[0]).toBeCloseTo(r.base.x, 0);
        expect(end[1]).toBeCloseTo(r.base.y, 0);
      }
    }
  });

  // The arrowhead and the rate are worked out apart from the line: they must stay on it.
  it('draw the arrowhead at the tip and the rate on the line, either way, on random graphs', () => {
    for (const g of randomGraphs(30)) {
      const layout = layoutGraph(g);
      for (const e of g.edges) {
        const r = layout.edges.get(e.id)!;
        const { path, head } = drawRoute(r);
        const corners = [...head.matchAll(/(-?[\d.]+),(-?[\d.]+)/g)].map(m => ({
          x: Number(m[1]),
          y: Number(m[2]),
        }));
        // Within the rounding of the path, to a tenth of a px.
        expect(Math.abs(corners[1].x - r.tip.x)).toBeLessThanOrEqual(0.05 + 1e-9);
        expect(Math.abs(corners[1].y - r.tip.y)).toBeLessThanOrEqual(0.05 + 1e-9);
        // Its back is behind the tip, the way the edge goes, and square to it.
        const back = { x: (corners[0].x + corners[2].x) / 2, y: (corners[0].y + corners[2].y) / 2 };
        expect(Math.sign(r.tip.y - back.y)).toBe(r.tip.y > r.from.y ? 1 : -1);
        const along = { x: r.tip.x - back.x, y: r.tip.y - back.y };
        const across = { x: corners[2].x - corners[0].x, y: corners[2].y - corners[0].y };
        const cos =
          (along.x * across.x + along.y * across.y) /
          (Math.hypot(along.x, along.y) * Math.hypot(across.x, across.y));
        expect(Math.abs(cos)).toBeLessThan(0.05);
        // To the line between the points sampled, which are a few px apart.
        const pts = sample(path);
        const near = Math.min(...pts.slice(1).map((p, i) => toSegment(r.label, pts[i], p)));
        expect(near).toBeLessThan(2);
      }
    }
  });

  // A straight edge used to hold a lane in each row it passed and cross the row elsewhere,
  // on top of the edge given the lane beside it.
  it('keep a straight edge apart from the others in the rows it passes, on random graphs', () => {
    let straight = 0;
    for (const g of randomGraphs(60)) {
      const layout = layoutGraph(g);
      const rows = [...new Set([...layout.nodes.values()].map(p => p.y))];
      const at = new Map<number, { x: number; straight: boolean }[]>();
      for (const e of g.edges) {
        const r = layout.edges.get(e.id)!;
        if (r.tip.y <= r.from.y) continue;
        const points = sample(drawRoute(r).path);
        const mids = rows
          .filter(y => y > r.from.y && y + NODE_H < r.tip.y)
          .map(y => y + NODE_H / 2);
        const isStraight = !r.via.length && mids.length > 0;
        if (isStraight) straight++;
        for (const y of mids) {
          const p = points.reduce((a, b) => (Math.abs(b.y - y) < Math.abs(a.y - y) ? b : a));
          at.set(y, [...(at.get(y) ?? []), { x: p.x, straight: isStraight }]);
        }
      }
      for (const list of at.values())
        list.forEach((a, i) =>
          list.slice(i + 1).forEach(b => {
            if (a.straight || b.straight) expect(Math.abs(a.x - b.x)).toBeGreaterThanOrEqual(4);
          })
        );
    }
    // Enough to tell: packed from side to side, fewer edges line up across rows.
    expect(straight).toBeGreaterThan(8);
  });

  // Drawn from the head itself: its tip, then its back corners.
  it('size the arrowhead by the line, within the room the layout keeps', () => {
    expect(arrowSize(ARROW, 2.5).length).toBeGreaterThan(arrowSize(ARROW, 1.5).length);
    const corners = (head: string) =>
      (head.match(/-?[\d.]+,-?[\d.]+/g) ?? []).map(xy => {
        const [x, y] = xy.split(',').map(Number);
        return { x, y };
      });
    // Apart along one of the six edges of the two: no overlap.
    const apart = (a: Point[], b: Point[]) =>
      [a, b].some(poly =>
        poly.some((p, i) => {
          const q = poly[(i + 1) % 3];
          const along = (v: Point) => (q.y - p.y) * v.x - (q.x - p.x) * v.y;
          const [ia, ib] = [a.map(along), b.map(along)];
          return (
            Math.max(...ia) <= Math.min(...ib) + 0.05 || Math.max(...ib) <= Math.min(...ia) + 0.05
          );
        })
      );
    for (const g of randomGraphs(60)) {
      const layout = layoutGraph(g);
      const thin = new Map<string, Point[][]>();
      for (const e of g.edges) {
        const r = layout.edges.get(e.id)!;
        for (const w of [1.5, 2.5]) {
          const [left, tip, right] = corners(drawRoute(r, w).head);
          const back = { x: (left.x + right.x) / 2, y: (left.y + right.y) / 2 };
          expect(Math.hypot(tip.x - back.x, tip.y - back.y)).toBeLessThanOrEqual(r.arrow + 0.1);
          expect(Math.hypot(left.x - right.x, left.y - right.y)).toBeLessThanOrEqual(r.arrow + 0.1);
        }
        thin.set(e.target, [...(thin.get(e.target) ?? []), corners(drawRoute(r, 1.5).head)]);
      }
      for (const heads of thin.values())
        heads.forEach((a, i) => heads.slice(i + 1).forEach(b => expect(apart(a, b)).toBe(true)));
    }
  });

  // Two edges between the same pair, one with mTLS and one without, run side by side.
  it('put rate labels where they do not cover each other', () => {
    const g = buildGraph(
      [flow('a/x', 'a/y'), flow('a/x', 'a/y', 'no-mtls'), flow('a/x', 'a/z')],
      inside('a')
    );
    expect(g.edges.length).toBe(3);
    const labels = [...layoutGraph(g).edges.values()].map(r => r.label);
    labels.forEach((p, i) =>
      labels.slice(i + 1).forEach(q => expect(labelsOverlap(p, q)).toBe(false))
    );
  });
});

describe('edgeWidth', () => {
  it('goes from 1.5 px to 2.5 px over three tenfold steps below the busiest edge', () => {
    expect(edgeWidth(1e6, 1e6)).toBe(2.5);
    expect(edgeWidth(5e6, 1e6)).toBe(2.5);
    expect(edgeWidth(1e5, 1e6)).toBeCloseTo(1.5 + 2 / 3);
    expect(edgeWidth(1e4, 1e6)).toBeCloseTo(1.5 + 1 / 3);
    expect(edgeWidth(1e3, 1e6)).toBe(1.5);
    expect(edgeWidth(10, 1e6)).toBe(1.5);
    expect(edgeWidth(0, 1e6)).toBe(1.5);
    expect(edgeWidth(10, 0)).toBe(1.5);
    expect(edgeWidth(NaN, 1e6)).toBe(1.5);
  });
});
