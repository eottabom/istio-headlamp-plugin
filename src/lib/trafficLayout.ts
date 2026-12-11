/**
 * Top-to-bottom layered layout of the Traffic Map, with dagre. Workloads are drawn
 * inside a box for their namespace; other nodes stay out.
 *
 * Kept free of Headlamp and React imports so it can be tested without a cluster.
 */
import dagre from '@dagrejs/dagre';
import { TrafficGraph } from './trafficGraph';

// Node size of Headlamp's Map, a little taller for a line of rates under the name.
export const NODE_W = 220;
export const NODE_H = 80;
/** Margin of a namespace box around its workloads, and the room for its title. */
export const BOX_PAD = 16;
export const BOX_TITLE = 44;
/** Width and length of an arrowhead, where there is room for it, and at the least. */
export const ARROW = 9;
export const ARROW_MIN = 4;

export const groupId = (namespace: string) => `group:${namespace}`;

export interface Point {
  x: number;
  y: number;
}

/** A point an edge passes, and how steeply it may pass it there, as |dx/dy|. */
export interface Via extends Point {
  slope?: number;
}

export interface Box extends Point {
  w: number;
  h: number;
}

/** How an edge is drawn, worked out once with the layout. */
export interface Route {
  /**
   * Where it leaves its source: the middle of its bottom, or, for an edge drawn
   * backwards, up the map, a side.
   */
  from: Point;
  /** The tip of its arrowhead: on top of its target, or backwards, on a side. */
  tip: Point;
  /**
   * Where it passes between its ends. Forward: the middle of each row of nodes it
   * crosses, in the gap there it takes; or, where the curve through that point would
   * leave the gap, its way in and out of the row, which keeps it inside. Backward: the
   * same climbing up, from beside its source to beside its target. Between rows there
   * are no nodes.
   */
  via: Via[];
  /** Width and length of its arrowhead: smaller where too many reach one node. */
  arrow: number;
  /**
   * How far it leans leaving its source and reaching its target, as dx per unit of y
   * the way it goes: forward towards where it goes next, up to END_LEAN; backward out
   * of the side of its source and into the side of its target, as LEAN_OUT and LEAN_IN.
   */
  ends: [number, number];
  /** Where its rate goes, clear of the nodes and of the rates shown with it. */
  label: Point;
}

export interface Layout {
  /** Top-left corner of each node. */
  nodes: Map<string, Point>;
  /** Namespace boxes, by groupId. */
  groups: Map<string, Box>;
  edges: Map<string, Route>;
}

/** Space between rows of nodes, and around the map. */
const ROW_GAP = 160;
const MARGIN = 20;
/** Room an edge keeps beside the nodes of a row it passes. */
const GAP_MARGIN = 20;
/** Gap between edges that pass a row through the same gap. */
const LANE = 10;
/** Gap between the arrowheads on top of a node, and the width they spread over. */
const END_GAP = 18;
const END_SPAN = NODE_W - 40;
/** The most an edge leans out of its source and into its target, as dx/dy. */
const END_LEAN = 1.5;
/**
 * How far an edge drawn backwards leans out of the side of its source, and into the side
 * of its target, as dx/dy; and how far from the top and bottom of a side it may end.
 */
const LEAN_OUT: Span = [0.3, 1.5];
const LEAN_IN: Span = [0.8, 1.5];
const SIDE_PAD = 16;
/** Room a straight edge keeps around the nodes it passes. */
const STRAIGHT_PAD = 14;
/** Room a rate label takes. */
export const LABEL_W = 76;
export const LABEL_H = 24;

type Span = [number, number];

/** A row of nodes, with the title above and the margin below of the boxes in it. */
const band = (y: number): Span => [y - BOX_TITLE, y + NODE_H + BOX_PAD];

/** One row an edge passes, and the gap it takes there. */
interface Pass {
  y: number;
  gap: Span;
  /** Its gap within the row, for the lanes. */
  key: string;
}

/** A pass with the lane it was given. */
interface Lane extends Pass {
  x: number;
  /** Where the edge may go in and out of the row without meeting its neighbours. */
  span: Span;
  /** How steeply it may cross the row and stay in its gap, as |dx/dy|. */
  slope: number;
  split: boolean;
}

type Plan =
  | { way: 'down'; rows: Pass[]; slope: number }
  | { way: 'up'; from: Pass; rows: Pass[]; to: Pass; slope: number };

export function layoutGraph(graph: TrafficGraph): Layout {
  const g = new dagre.graphlib.Graph({ compound: true, multigraph: true });
  g.setGraph({ rankdir: 'TB', nodesep: 60, ranksep: ROW_GAP, marginx: 20, marginy: 20 });
  g.setDefaultEdgeLabel(() => ({}));
  for (const n of graph.nodes) {
    g.setNode(n.id, { width: NODE_W, height: NODE_H });
    if (n.namespace) {
      if (!g.hasNode(groupId(n.namespace))) g.setNode(groupId(n.namespace), {});
      g.setParent(n.id, groupId(n.namespace));
    }
  }
  for (const e of graph.edges) g.setEdge(e.source, e.target, {}, e.id);
  dagre.layout(g);

  // dagre puts every node of a rank at the same y, so nodes stand in rows. With
  // namespace boxes it leaves room for their borders between rows, which can double
  // the height; rows are moved back to ROW_GAP apart, keeping their order.
  const tops = [...new Set(graph.nodes.map(n => g.node(n.id).y - NODE_H / 2))].sort(
    (a, b) => a - b
  );
  const rows = tops.map((_, i) => MARGIN + BOX_TITLE + i * (NODE_H + ROW_GAP));
  const moveY = (y: number) => {
    const i = tops.findIndex((t, k) => y < (k + 1 < tops.length ? tops[k + 1] : Infinity));
    if (i < 0 || y < tops[0]) return rows[0] + y - tops[0];
    if (y <= tops[i] + NODE_H || i + 1 === tops.length) return rows[i] + y - tops[i];
    const span = tops[i + 1] - tops[i] - NODE_H;
    return rows[i] + NODE_H + ((y - tops[i] - NODE_H) * ROW_GAP) / span;
  };

  const nodes = new Map<string, Point>();
  for (const n of graph.nodes) {
    const { x, y } = g.node(n.id);
    nodes.set(n.id, { x: x - NODE_W / 2, y: moveY(y - NODE_H / 2) });
  }

  // A box hugs its workloads, cut at the sides to the box dagre made for the namespace.
  // dagre's boxes never overlap, and moving the rows keeps their order, so these do
  // not either.
  const groups = new Map<string, Box>();
  for (const ns of new Set(graph.nodes.map(n => n.namespace).filter(Boolean) as string[])) {
    const members = graph.nodes.filter(n => n.namespace === ns).map(n => nodes.get(n.id)!);
    const d = g.node(groupId(ns));
    const left = Math.max(Math.min(...members.map(p => p.x)) - BOX_PAD, d.x - d.width / 2);
    const right = Math.min(
      Math.max(...members.map(p => p.x + NODE_W)) + BOX_PAD,
      d.x + d.width / 2
    );
    const top = Math.min(...members.map(p => p.y)) - BOX_TITLE;
    const bottom = Math.max(...members.map(p => p.y + NODE_H)) + BOX_PAD;
    groups.set(groupId(ns), { x: left, y: top, w: right - left, h: bottom - top });
  }

  // What an edge passes around in a row: its nodes, and the boxes of namespaces other
  // than those of its ends, over all of their height, rows without their workloads
  // included. Boxes of its own namespaces it goes into.
  const cards = new Map<number, Span[]>(rows.map(y => [y, []]));
  for (const p of nodes.values()) cards.get(p.y)!.push([p.x, p.x + NODE_W]);
  const obstacles = (y: number, own: string[]) => [
    ...cards.get(y)!.map(span => ({ span, box: undefined as string | undefined })),
    ...[...groups]
      .filter(([id, b]) => !own.includes(id) && b.y < y + NODE_H && b.y + b.h > y)
      .map(([id, b]) => ({ span: [b.x, b.x + b.w] as Span, box: id as string | undefined })),
  ];
  // A box an edge passes in more than one row, or between rows, it passes on one side:
  // the side it took first, or the side its ends are on.
  type Sides = Map<string, number>;
  const sideOf = ([lo, hi]: Span, x: number) => (x < (lo + hi) / 2 ? -1 : 1);
  const keepSides = (y: number, x: number, own: string[], sides: Sides) => {
    for (const o of obstacles(y, own))
      if (o.box && !sides.has(o.box)) sides.set(o.box, sideOf(o.span, x));
  };
  const pick = (y: number, own: string[], sides: Sides, far: (g: Span) => number): Span => {
    const os = obstacles(y, own);
    const all = gaps(os.map(o => o.span));
    const onSide = all.filter(gap =>
      os.every(
        o =>
          !o.box ||
          !sides.has(o.box) ||
          (sides.get(o.box)! < 0 ? gap[1] <= o.span[0] : gap[0] >= o.span[1])
      )
    );
    const gap = (onSide.length ? onSide : all).reduce((best, g) => (far(g) < far(best) ? g : best));
    keepSides(y, (gap[0] + gap[1]) / 2, own, sides);
    return gap;
  };
  /** The gap right beside a node, on one side, if there is room there. */
  const beside = (node: Point, side: number, own: string[]) =>
    gaps(obstacles(node.y, own).map(o => o.span)).find(([lo, hi]) =>
      side > 0
        ? lo >= node.x + NODE_W && lo <= node.x + NODE_W + GAP_MARGIN + 0.01
        : hi <= node.x && hi >= node.x - GAP_MARGIN - 0.01
    );

  const dagrePoints = new Map(
    graph.edges.map(e => [
      e.id,
      (g.edge({ v: e.source, w: e.target, name: e.id })?.points ?? []).map(({ x, y }) => ({
        x,
        y: moveY(y),
      })),
    ])
  );
  const dagreAt = (id: string, y: number) =>
    dagrePoints.get(id)!.find(p => p.y >= y && p.y <= y + NODE_H)?.x;
  const namespaceOf = new Map(graph.nodes.map(n => [n.id, n.namespace]));
  const ownOf = (e: TrafficGraph['edges'][number]) =>
    [namespaceOf.get(e.source), namespaceOf.get(e.target)].filter(Boolean).map(n => groupId(n!));
  const centre = (id: string) => nodes.get(id)!.x + NODE_W / 2;

  // A backward edge climbs beside its source and reaches its target from the side: for
  // ends apart, the sides facing each other; for ends that overlap, the same side of
  // both, towards the target, so it does not cross under one of them to the other; for
  // ends above each other, the side of dagre's route.
  const climbSide = new Map<string, [number, number]>();
  for (const e of graph.edges) {
    if (nodes.get(e.target)!.y > nodes.get(e.source)!.y) continue;
    const [sx, tx] = [centre(e.source), centre(e.target)];
    const pts = dagrePoints.get(e.id)!;
    const route = pts.length > 2 ? pts[Math.floor(pts.length / 2)].x : sx + 1;
    const towards = Math.sign(tx - sx);
    if (Math.abs(tx - sx) >= NODE_W + 2 * GAP_MARGIN) climbSide.set(e.id, [towards, -towards]);
    else if (Math.abs(tx - sx) >= NODE_W / 2) climbSide.set(e.id, [towards, towards]);
    else climbSide.set(e.id, Array(2).fill(route >= sx ? 1 : -1) as [number, number]);
  }

  // Edges leave the bottom of a node from one point and fan out. They arrive on top of
  // a node apart, in the order they come from, so each keeps its own arrowhead; where
  // too many arrive for ARROW, the arrowheads are made smaller to stay apart. Edges
  // drawn backwards end on a side instead: see `ports` below.
  const ends = new Map<string, { in: number; arrow: number; lean: number }>();
  const byTarget = new Map<string, { id: string; x: number }[]>();
  for (const e of graph.edges) {
    if (climbSide.has(e.id)) continue;
    const pts = dagrePoints.get(e.id)!;
    const x = pts.length > 2 ? pts[pts.length - 2].x : nodes.get(e.source)!.x;
    byTarget.set(e.target, [...(byTarget.get(e.target) ?? []), { id: e.id, x }]);
  }
  for (const list of byTarget.values()) {
    list.sort((a, b) => a.x - b.x || a.id.localeCompare(b.id));
    const gap = Math.min(END_GAP, END_SPAN / Math.max(list.length - 1, 1));
    // An arrowhead is no wider than this: two more keep them apart.
    const arrow = Math.max(Math.min(ARROW, gap - 2), ARROW_MIN);
    // Side by side and leaning alike, arrowheads are gap * cos(lean) apart: they lean no
    // more than keeps that wide enough, and not at all where it is not.
    const room = gap / (arrow + 2);
    const lean =
      list.length < 2 ? END_LEAN : room > 1 ? Math.min(END_LEAN, Math.sqrt(room * room - 1)) : 0;
    list.forEach(({ id }, i) =>
      ends.set(id, { in: (i - (list.length - 1) / 2) * gap, arrow, lean })
    );
  }

  /**
   * Where an edge drawn forward starts, and where its line stops, at the back of its
   * arrowhead. One drawn backwards goes between the gaps beside its ends: from the
   * middles of their bottom and top until it has its sides.
   */
  const endsOf = (e: TrafficGraph['edges'][number]) => {
    const s = nodes.get(e.source)!;
    const t = nodes.get(e.target)!;
    const end = ends.get(e.id);
    return [
      { x: s.x + NODE_W / 2, y: s.y + NODE_H },
      { x: t.x + NODE_W / 2 + (end?.in ?? 0), y: t.y - (end?.arrow ?? 0) },
    ];
  };

  // Each edge takes, in each row it passes, the gap nearest the straight line between
  // its ends, as close to that line as the gap allows, so it bends as little as it can.
  const plans = new Map<string, Plan>();
  const inGap = new Map<string, { id: string; dagre: number; want: number; gap: Span }[]>();
  const enter = (id: string, y: number, gap: Span, want: number, dagre = want): Pass => {
    // Edges share lanes in a gap between nodes, whichever boxes each of them avoids.
    const room = gaps(cards.get(y)!).find(([lo, hi]) => lo <= gap[0] && gap[1] <= hi) ?? gap;
    const key = `${y}:${room[0]}`;
    inGap.set(key, [...(inGap.get(key) ?? []), { id, dagre, want, gap }]);
    return { y, gap, key };
  };
  for (const e of graph.edges) {
    const [source, target] = endsOf(e);
    const s = nodes.get(e.source)!;
    const t = nodes.get(e.target)!;
    const own = ownOf(e);
    const sides: Sides = new Map();
    const between = (y: number) => y > Math.min(s.y, t.y) && y < Math.max(s.y, t.y);
    if (t.y > s.y) {
      keepSides(s.y, source.x, own, sides);
      keepSides(t.y, target.x, own, sides);
      const slope = (target.x - source.x) / (target.y - source.y);
      const passes = rows.filter(between).map(y => {
        const line = source.x + slope * (y + NODE_H / 2 - source.y);
        const dagre = dagreAt(e.id, y) ?? line;
        const gap = pick(y, own, sides, g => distance(line, g) + distance(dagre, g) / 1000);
        return enter(e.id, y, gap, clamp(line, gap), dagre);
      });
      plans.set(e.id, { way: 'down', rows: passes, slope });
      continue;
    }
    // Backward: up the gap beside its source, through the rows between, and down into
    // its target from the gap beside it. Where there is no room on one side, the other.
    const [sideS, sideT] = climbSide.get(e.id)!;
    const besideOf = (node: Point, side: number): { gap: Span; want: number } => {
      const gap = beside(node, side, own) ?? beside(node, -side, own);
      if (gap) return { gap, want: gap[0] >= node.x + NODE_W ? gap[0] : gap[1] };
      const nearest = pick(node.y, own, new Map(), g => distance(node.x + NODE_W / 2, g));
      return { gap: nearest, want: clamp(node.x + NODE_W / 2, nearest) };
    };
    const a = besideOf(s, sideS);
    const b = t.y === s.y ? a : besideOf(t, sideT);
    keepSides(s.y, a.want, own, sides);
    keepSides(t.y, b.want, own, sides);
    const from = enter(e.id, s.y, a.gap, a.want);
    const to = t.y === s.y ? from : enter(e.id, t.y, b.gap, b.want);
    const slope = (b.want - a.want) / (t.y + NODE_H - s.y || 1);
    const passes = rows
      .filter(between)
      .reverse()
      .map(y => {
        const line = a.want + slope * (y + NODE_H / 2 - s.y);
        const dagre = dagreAt(e.id, y) ?? line;
        const gap = pick(y, own, sides, g => distance(line, g) + distance(dagre, g) / 1000);
        return enter(e.id, y, gap, clamp(line, gap), dagre);
      });
    plans.set(e.id, { way: 'up', from, rows: passes, to, slope });
  }

  // Edges sharing a gap keep their order, a lane apart, each inside the gap it took.
  // Where that is too narrow, they come closer, and may use half the room kept from nodes.
  const lanes = new Map<string, { x: number; span: Span }>();
  for (const [key, list] of inGap) {
    list.sort((a, b) => a.want - b.want || a.dagre - b.dagre || a.id.localeCompare(b.id));
    const n = list.length;
    const [lo, hi] = [Math.min(...list.map(l => l.gap[0])), Math.max(...list.map(l => l.gap[1]))];
    const more = hi - lo < (n - 1) * LANE ? GAP_MARGIN / 2 : 0;
    const bounds = list.map(({ gap }): Span => [gap[0] - more, gap[1] + more]);
    const step = n > 1 ? Math.min(LANE, (hi - lo + 2 * more) / (n - 1)) : 0;
    const xs = list.map(l => l.want);
    xs[0] = Math.max(xs[0], bounds[0][0]);
    for (let i = 1; i < n; i++) xs[i] = Math.max(xs[i], xs[i - 1] + step, bounds[i][0]);
    xs[n - 1] = Math.min(xs[n - 1], bounds[n - 1][1]);
    for (let i = n - 2; i >= 0; i--) xs[i] = Math.min(xs[i], xs[i + 1] - step, bounds[i][1]);
    list.forEach((l, i) => {
      const [left, right] = bounds[i];
      lanes.set(`${l.id}@${key}`, {
        x: clamp(xs[i], bounds[i]),
        span: [
          i ? Math.max(left, xs[i] - (xs[i] - xs[i - 1]) / 4) : left,
          i < n - 1 ? Math.min(right, xs[i] + (xs[i + 1] - xs[i]) / 4) : right,
        ],
      });
    });
  }

  // Where an edge may go at a height: the free width there, between the nodes of the
  // row at that height and the boxes of other namespaces, that it is in; in a row it
  // passes, its lane in it.
  const boxes = [...groups];
  const freeAt = (y: number, own: string[]) => {
    const row = rows.find(r => y >= r && y <= r + NODE_H);
    return gaps([
      ...(row === undefined ? [] : cards.get(row)!),
      ...boxes
        .filter(([id, b]) => !own.includes(id) && y >= b.y && y <= b.y + b.h)
        .map(([, b]): Span => [b.x, b.x + b.w]),
    ]);
  };
  const roomAt = (y: number, x: number, own: string[], passes: Lane[]): Span => {
    const free = freeAt(y, own).find(([lo, hi]) => lo - 0.5 <= x && x <= hi + 0.5) ?? [
      -Infinity,
      Infinity,
    ];
    const lane = passes.find(r => y >= r.y && y <= r.y + NODE_H);
    if (!lane) return free;
    const both: Span = [Math.max(lane.span[0], free[0]), Math.min(lane.span[1], free[1])];
    return both[0] <= both[1] ? both : lane.span;
  };

  // An edge drawn backwards leaves its source from the side its lane is on, leaning out
  // and up, and reaches its target the same way, leaning in: no U-turns at its ends.
  // On a side, edges leaving share one point, at the top, and edges arriving each have
  // their own below it, those from further out higher, so none crosses another there.
  const ports = new Map<string, { from: Point; tip: Point; arrow: number; sides: Span }>();
  const onSide = new Map<string, { id: string; out: boolean; far: number }[]>();
  const portSide = (id: string, x: number) => (x >= centre(id) ? 1 : -1);
  const laneX = (id: string, p: Pass) => lanes.get(`${id}@${p.key}`)!.x;
  for (const e of graph.edges) {
    const plan = plans.get(e.id)!;
    if (plan.way === 'down') continue;
    const [a, b] = [laneX(e.id, plan.from), laneX(e.id, plan.to)];
    const add = (node: string, x: number, out: boolean) => {
      const key = `${node}:${portSide(node, x)}`;
      const far = Math.abs(x - centre(node));
      onSide.set(key, [...(onSide.get(key) ?? []), { id: e.id, out, far }]);
    };
    add(e.source, a, true);
    add(e.target, b, false);
  }
  const portAt = new Map<string, { y: number; arrow: number }>();
  for (const [key, list] of onSide) {
    const node = nodes.get(key.slice(0, key.lastIndexOf(':')))!;
    const outs = list.filter(p => p.out);
    const ins = list.filter(p => !p.out).sort((p, q) => q.far - p.far || p.id.localeCompare(q.id));
    const slots = (outs.length ? 1 : 0) + ins.length;
    const step = slots > 1 ? Math.min(END_GAP, (NODE_H - 2 * SIDE_PAD) / (slots - 1)) : 0;
    const y = (k: number) => node.y + NODE_H / 2 + (k - (slots - 1) / 2) * step;
    // Leaning alike, arrowheads a step apart up a side are this far apart across.
    const across = (step * LEAN_IN[0]) / Math.hypot(1, LEAN_IN[0]);
    const arrow = slots > 1 ? Math.max(Math.min(ARROW, across - 2), ARROW_MIN) : ARROW;
    for (const p of outs) portAt.set(`${p.id}:out`, { y: y(0), arrow });
    ins.forEach((p, i) => portAt.set(`${p.id}:in`, { y: y(i + (outs.length ? 1 : 0)), arrow }));
  }
  for (const e of graph.edges) {
    const plan = plans.get(e.id)!;
    if (plan.way === 'down') continue;
    const [s, t] = [nodes.get(e.source)!, nodes.get(e.target)!];
    const sides: Span = [
      portSide(e.source, laneX(e.id, plan.from)),
      portSide(e.target, laneX(e.id, plan.to)),
    ];
    const edgeX = (n: Point, side: number) => (side > 0 ? n.x + NODE_W : n.x);
    const out = portAt.get(`${e.id}:out`)!;
    const into = portAt.get(`${e.id}:in`)!;
    ports.set(e.id, {
      from: { x: edgeX(s, sides[0]), y: out.y },
      tip: { x: edgeX(t, sides[1]), y: into.y },
      arrow: into.arrow,
      sides,
    });
  }

  const edges = new Map<string, Route>();
  /** Labels placed so far, by node: those of a node's edges are shown together. */
  const shown = new Map<string, Box[]>();
  const cardBoxes = [...nodes.values()].map(p => ({ ...p, w: NODE_W, h: NODE_H }));
  // A namespace title is drawn above the edges, and so above their rates too.
  const titles = [...groups.values()].map(b => ({ ...b, h: BOX_TITLE }));
  // What a straight edge keeps clear of: nodes and namespace boxes, with room around them.
  const roomy = [
    ...[...nodes].map(([id, p]) => ({ id, ...p, w: NODE_W, h: NODE_H })),
    ...[...groups].map(([id, b]) => ({ id, ...b })),
  ].map(b => ({
    id: b.id,
    x: b.x - STRAIGHT_PAD,
    y: b.y - STRAIGHT_PAD,
    w: b.w + 2 * STRAIGHT_PAD,
    h: b.h + 2 * STRAIGHT_PAD,
  }));
  for (const e of graph.edges) {
    const plan = plans.get(e.id)!;
    const port = ports.get(e.id);
    const [source, target] = port ? [port.from, port.tip] : endsOf(e);
    const own = ownOf(e);
    const walls = [
      ...cardBoxes,
      ...[...groups].filter(([id]) => !own.includes(id)).map(([, b]) => b),
    ];
    const crossedOf = (of: Box[], samples: Point[]) => {
      // Only the walls in reach of the samples, for speed: a map has many.
      const xs = samples.map(p => p.x);
      const ys = samples.map(p => p.y);
      const [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
      return of.filter(
        w =>
          w.x < x1 &&
          w.x + w.w > x0 &&
          w.y < y1 &&
          w.y + w.h > y0 &&
          samples.some(
            p => p.x > w.x + 1 && p.x < w.x + w.w - 1 && p.y > w.y + 1 && p.y < w.y + w.h - 1
          )
      );
    };
    const crossed = (samples: Point[]) => crossedOf(walls, samples);
    const lane = (p: Pass): Lane => {
      const { x, span } = lanes.get(`${e.id}@${p.key}`)!;
      const room = Math.max(Math.min(x - p.gap[0], p.gap[1] - x), 0);
      return { ...p, x, span, slope: room / ((band(0)[1] - band(0)[0]) / 2), split: false };
    };
    const end = ends.get(e.id) ?? { in: 0, arrow: port!.arrow, lean: 0 };
    let via: Via[];
    let lean: [number, number] = [0, 0];
    let base = target;
    let tip = { x: target.x, y: target.y + end.arrow };
    // Forward, it goes straight where nothing is in the way: no other node and no box of
    // another namespace, with room around them. Its slope stays within END_LEAN and the
    // lean its target allows beside the edges arriving there, and in each row it passes
    // it stays inside the lane it holds there, apart from the edges beside it.
    const slope = (tip.x - source.x) / (tip.y - source.y);
    const at = (y: number) => source.x + slope * (y - source.y);
    const straight =
      plan.way === 'down' &&
      Math.abs(slope) <= Math.min(END_LEAN, end.lean) &&
      plan.rows.every(p => {
        const { span } = lane(p);
        return [p.y, p.y + NODE_H].every(y => at(y) >= span[0] && at(y) <= span[1]);
      }) &&
      !crossedOf(
        roomy.filter(b => b.id !== e.source && b.id !== e.target && !own.includes(b.id)),
        sampleSegment({ a: source, c1: source, c2: tip, b: tip })
      ).length;
    if (straight) {
      via = [];
      lean = [slope, slope];
      base = { x: tip.x - slope * end.arrow, y: target.y };
    } else if (plan.way === 'down') {
      // It leans out of its source towards the first row it passes, and into its target
      // from the last; the tip of its arrowhead stays where it was, the line ends behind.
      const rows = plan.rows.map(lane);
      const mid = (r: Lane) => ({ x: r.x, y: r.y + NODE_H / 2 });
      const toward = (a: Point, b: Point, cap: number) =>
        clamp((b.x - a.x) / (b.y - a.y), [-cap, cap]);
      const full: [number, number] = [
        toward(source, rows.length ? mid(rows[0]) : tip, END_LEAN),
        toward(rows.length ? mid(rows[rows.length - 1]) : source, tip, end.lean),
      ];
      // Leaning, an end can reach the corner of a node or box beside it.
      const tryLean = (k: number, guard = false) => {
        const l: [number, number] = [full[0] * k, full[1] * k];
        const back = { x: tip.x - l[1] * end.arrow, y: target.y };
        // Guarded, it goes straight down past the boxes beside its source and its target.
        const past: [Via[], Via[]] = guard
          ? [
              [{ x: source.x, y: band(source.y - NODE_H)[1], slope: 0 }],
              [{ x: back.x, y: band(target.y + end.arrow)[0], slope: 0 }],
            ]
          : [[], []];
        const inner = settle(
          rows.map(r => ({ ...r })),
          plan.slope,
          true,
          p => segments(source, back, [...past[0], ...p, ...past[1]], l)
        );
        const pts = [...past[0], ...inner, ...past[1]];
        const hits = crossed(segments(source, back, pts, l).flatMap(sampleSegment));
        return { lean: l, base: back, via: pts, hits };
      };
      // Where it would cross one, it leans half as much, goes straight down, or goes
      // straight down past the boxes beside its ends too: whichever crosses fewest, first.
      let best = tryLean(1);
      if (best.hits.length)
        for (const next of [() => tryLean(0.5), () => tryLean(0), () => tryLean(0, true)]) {
          const c = next();
          if (c.hits.length < best.hits.length) best = c;
          if (!best.hits.length) break;
        }
      ({ lean, base, via } = best);
      // Then it is pulled smooth, like a band held at its ends: it bends as little as the
      // room it has allows, spreading each turn over the free space around it. Kept
      // unless it would cross something the route above does not.
      const before = segments(source, base, via, lean).flatMap(sampleSegment);
      const pulled = relax(
        source,
        tip,
        y => (y >= base.y ? base.x + lean[1] * (y - base.y) : xOn(before, y)),
        (y, x) => roomAt(y, x, own, rows),
        [
          [-END_LEAN, END_LEAN],
          [-end.lean, end.lean],
        ]
      );
      const smooth = ending(pulled, end.arrow);
      const after = segments(source, smooth.base, smooth.via, smooth.lean).flatMap(sampleSegment);
      if (crossed(after).every(w => best.hits.includes(w))) ({ lean, base, via } = smooth);
    } else {
      const [from, to] = [lane(plan.from), lane(plan.to)];
      const { sides } = port!;
      const [s, t] = [nodes.get(e.source)!, nodes.get(e.target)!];
      tip = target;
      // First a route by its lanes: out of the side of its source to its lane above the
      // source's row, through the rows between, and from its lane below the target's
      // row into the side of the target.
      lean = [sides[0], -sides[1]];
      base = { x: tip.x - lean[1] * end.arrow, y: tip.y + end.arrow };
      const start = [source, { x: from.x, y: band(from.y)[0] }];
      const below = to.y === from.y ? [] : [{ x: to.x, y: band(to.y)[1] }];
      const passes = plan.rows.map(lane);
      const middle = settle(passes, plan.slope, false, pts =>
        climb([...start, ...pts, ...below, base], lean)
      );
      via = [...start.slice(1), ...middle, ...below];
      // Then pulled smooth from side to side, upside down, as forward edges are: held to
      // no point beside its ends, it neither swings wide of them nor turns sharply. It
      // leans out and in as LEAN_OUT and LEAN_IN have it, and beside its ends keeps off
      // them, but not their margin. Kept unless it crosses something the route does not.
      const flip = <P extends Point>(p: P): P => ({ ...p, y: -p.y });
      const drawnBy = (l: [number, number], b: Point, v: Via[]) =>
        climb([source, ...v, b], l).flatMap(sampleSegment);
      const before = drawnBy(lean, base, via);
      const besideEnd = (y: number, x: number): Span | undefined => {
        const at = (
          [
            [s, sides[0]],
            [t, sides[1]],
          ] as [Point, number][]
        ).find(([n]) => y > n.y && y < n.y + NODE_H);
        if (!at) return undefined;
        const [n, side] = at;
        const free = gaps([
          ...cards.get(n.y)!.filter(([lo]) => lo !== n.x),
          ...[...groups]
            .filter(([id, b]) => !own.includes(id) && y >= b.y && y <= b.y + b.h)
            .map(([, b]): Span => [b.x, b.x + b.w]),
        ]).find(([lo, hi]) => lo - 0.5 <= x && x <= hi + 0.5) ?? [-Infinity, Infinity];
        const edge = side > 0 ? n.x + NODE_W : n.x;
        const span: Span =
          side > 0 ? [Math.max(free[0], edge), free[1]] : [free[0], Math.min(free[1], edge)];
        return span[0] <= span[1] ? span : [edge, edge];
      };
      const leaning = (side: number, [lo, hi]: Span): Span => (side > 0 ? [lo, hi] : [-hi, -lo]);
      const pulled = relax(
        flip(source),
        flip(tip),
        (
          flipped => (u: number) =>
            xOn(flipped, u)
        )(before.map(flip)),
        (u, x) => besideEnd(-u, x) ?? roomAt(-u, x, own, passes),
        [leaning(sides[0], LEAN_OUT), leaning(-sides[1], LEAN_IN)]
      );
      const smooth = ending(pulled, end.arrow);
      const next = { lean: smooth.lean, base: flip(smooth.base), via: smooth.via.map(flip) };
      const was = crossed(before);
      if (crossed(drawnBy(next.lean, next.base, next.via)).every(w => was.includes(w)))
        ({ lean, base, via } = next);
    }
    const { spots } = edgePath(source, base, via, lean);
    const near = [...new Set([e.source, e.target])].flatMap(n => shown.get(n) ?? []);
    const cost = (p: Point) => {
      const r = labelBox(p);
      return (
        [...cardBoxes, ...titles].reduce((sum, c) => sum + overlapArea(r, c), 0) +
        near.reduce((sum, q) => sum + 2 * overlapArea(r, q), 0)
      );
    };
    // The best place that covers nothing; failing that, the one that covers least.
    const label =
      spots.find(p => cost(p) === 0) ??
      spots.reduce((best, p) => (cost(p) < cost(best) ? p : best));
    for (const n of new Set([e.source, e.target]))
      shown.set(n, [...(shown.get(n) ?? []), labelBox(label)]);
    edges.set(e.id, { from: source, tip, via, arrow: end.arrow, ends: lean, label });
  }
  return { nodes, groups, edges };
}

/**
 * The points of the rows an edge passes: one in each, at the middle of its lane, which
 * it crosses no steeper than its gap allows, so it runs on through the row without a
 * bend. Where the curve still strays from the gap towards a node, it crosses that row
 * less steeply, down to straight down; failing that, it goes in and out of the row along
 * its slope and inside its lane.
 */
function settle(
  rows: Lane[],
  slope: number,
  down: boolean,
  curve: (points: Via[]) => Segment[]
): Via[] {
  const route = (): Via[] =>
    rows.flatMap(r => {
      const mid = r.y + NODE_H / 2;
      if (!r.split) return [{ x: r.x, y: mid, ...(r.slope < Infinity && { slope: r.slope }) }];
      const pts = band(r.y).map(y => ({ x: clamp(r.x + slope * (y - mid), r.span), y }));
      return down ? pts : pts.reverse();
    });
  for (;;) {
    // Coarser than elsewhere: it only has to find the rows it strays from by half a margin.
    const points = curve(route()).flatMap(s => sampleBy(s, GAP_MARGIN / 2));
    const stray = rows.find(r => {
      const [top, bottom] = band(r.y);
      return (
        !r.split &&
        points.some(p => p.y >= top && p.y <= bottom && distance(p.x, r.gap) > GAP_MARGIN / 2 + 0.5)
      );
    });
    if (!stray) return route();
    if (stray.slope === 0) stray.split = true;
    else stray.slope = stray.slope > 2 ? 1 : stray.slope > 0.05 ? stray.slope / 2 : 0;
  }
}

/** Spacing of the points an edge is pulled smooth through. */
const STEP = 10;
/** Weight of length against bending, when an edge is pulled smooth. */
const TAUT = 0.05;

/**
 * Points every STEP down from `start` to `end`, x as a function of y, that bend the least
 * (the sum of squared second differences, plus a little of length) while each stays in
 * the room it has: an active set, fixing the point that strays furthest at the edge of
 * its room and solving again, until none strays. It leaves `start` and reaches `end`
 * leaning, as dx/dy, within the spans given. `xAt` is a route that keeps to the room, which says which room is meant.
 */
function relax(
  start: Point,
  end: Point,
  xAt: (y: number) => number,
  room: (y: number, x: number) => Span,
  [leanStart, leanEnd]: [Span, Span]
): Point[] {
  const n = Math.max(4, Math.ceil((end.y - start.y) / STEP));
  const h = (end.y - start.y) / n;
  const ys = Array.from({ length: n + 1 }, (_, i) => start.y + i * h);
  const bounds = ys.map(
    (y, i): Span => (i === 0 ? [start.x, start.x] : i === n ? [end.x, end.x] : room(y, xAt(y)))
  );
  const lean = (b: Span, x: number, [lo, hi]: Span): Span => {
    const c: Span = [Math.max(b[0], x + lo * h), Math.min(b[1], x + hi * h)];
    return c[0] <= c[1] ? c : b;
  };
  bounds[1] = lean(bounds[1], start.x, leanStart);
  bounds[n - 1] = lean(bounds[n - 1], end.x, [-leanEnd[1], -leanEnd[0]]);
  const fixed = new Map<number, number>([
    [0, start.x],
    [n, end.x],
  ]);
  let xs = smoothest(n, fixed);
  // Each round fixes the point that strays furthest in each run of points that stray,
  // so a long edge needs few rounds.
  for (let round = 0; round < 4 * n; round++) {
    const worst: number[] = [];
    let run = -1;
    xs.forEach((x, i) => {
      const out = fixed.has(i) ? 0 : distance(x, bounds[i]);
      if (out <= 0.01) run = -1;
      else if (run < 0) worst.push((run = i));
      else if (out > distance(xs[worst[worst.length - 1]], bounds[worst[worst.length - 1]]))
        worst[worst.length - 1] = i;
    });
    if (!worst.length) break;
    for (const i of worst) fixed.set(i, clamp(xs[i], bounds[i]));
    xs = smoothest(n, fixed);
  }
  return ys.map((y, i) => ({ x: clamp(xs[i], bounds[i]), y }));
}

/** x[0..n] bending least, with the `fixed` ones held: a five-band linear system. */
function smoothest(n: number, fixed: Map<number, number>): number[] {
  const size = n + 1;
  const band = new Float64Array(size * 5);
  const at = (r: number, c: number) => r * 5 + c - r + 2;
  const rhs = new Float64Array(size);
  const add = (idx: number[], k: number[], w: number) =>
    idx.forEach((r, a) => idx.forEach((c, b) => (band[at(r, c)] += w * k[a] * k[b])));
  for (let i = 1; i < n; i++) add([i - 1, i, i + 1], [1, -2, 1], 1);
  for (let i = 0; i < n; i++) add([i, i + 1], [-1, 1], TAUT);
  for (const [i, v] of fixed) {
    band[at(i, i)] += 1e8;
    rhs[i] += 1e8 * v;
  }
  for (let i = 0; i < size; i++)
    for (let r = i + 1; r <= Math.min(i + 2, n); r++) {
      const f = band[at(r, i)] / band[at(i, i)];
      for (let c = i; c <= Math.min(i + 2, n); c++) band[at(r, c)] -= f * band[at(i, c)];
      rhs[r] -= f * rhs[i];
    }
  const x = new Array<number>(size).fill(0);
  for (let i = n; i >= 0; i--) {
    let sum = rhs[i];
    for (let c = i + 1; c <= Math.min(i + 2, n); c++) sum -= band[at(i, c)] * x[c];
    x[i] = sum / band[at(i, i)];
  }
  return x;
}

/** x of a curve, as points going down, at a height. */
function xOn(points: Point[], y: number): number {
  // The first point at or below y, by halves.
  let [lo, hi] = [0, points.length];
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (points[mid].y >= y) hi = mid;
    else lo = mid + 1;
  }
  const k = lo === points.length ? -1 : lo;
  if (k <= 0) return points[k < 0 ? points.length - 1 : 0].x;
  const [a, b] = [points[k - 1], points[k]];
  return b.y === a.y ? b.x : a.x + ((b.x - a.x) * (y - a.y)) / (b.y - a.y);
}

/** A pulled route down to the tip of an arrowhead, as Route has it. */
function ending(points: Point[], arrow: number) {
  const tip = points[points.length - 1];
  const base = { x: xOn(points, tip.y - arrow), y: tip.y - arrow };
  const last = points[points.length - 2];
  const lean: [number, number] = [
    (points[1].x - points[0].x) / (points[1].y - points[0].y),
    arrow ? (tip.x - base.x) / arrow : (tip.x - last.x) / (tip.y - last.y),
  ];
  // None just before the base: a stub there would turn sharply onto the arrowhead.
  return { lean, base, via: points.slice(1, -1).filter(p => p.y < base.y - STEP / 2) };
}

const labelBox = (p: Point): Box => ({
  x: p.x - LABEL_W / 2,
  y: p.y - LABEL_H / 2,
  w: LABEL_W,
  h: LABEL_H,
});

const overlapArea = (p: Box, q: Box) =>
  Math.max(0, Math.min(p.x + p.w, q.x + q.w) - Math.max(p.x, q.x)) *
  Math.max(0, Math.min(p.y + p.h, q.y + q.h) - Math.max(p.y, q.y));

/** Free widths of a row, GAP_MARGIN from what is taken: left of, between and right of. */
function gaps(taken: Span[]): Span[] {
  const sorted = [...taken].sort((a, b) => a[0] - b[0]);
  const spans: Span[] = [];
  let lo = -Infinity;
  for (const [left, right] of sorted) {
    spans.push([lo, left - GAP_MARGIN]);
    lo = Math.max(lo, right + GAP_MARGIN);
  }
  spans.push([lo, Infinity]);
  return spans.filter(([a, b]) => a <= b);
}

const clamp = (v: number, [lo, hi]: Span) => Math.min(Math.max(v, lo), hi);

const distance = (v: number, [lo, hi]: Span) => Math.max(lo - v, v - hi, 0);

const f = (n: number) => Math.round(n * 10) / 10;

/**
 * An edge from `source` to `target`, the back of its arrowhead.
 *
 * Forward, down the map, it goes through `via` (see Route) as one monotone cubic, x as
 * a function of y (d3's curveMonotoneY): it leans `lean` at its ends (see Route.ends),
 * heads straight down wherever it turns, and never overshoots a point. Backward, up the
 * map, the same, climbing.
 *
 * `spots` are places for its label, the best first.
 */
export function edgePath(
  source: Point,
  target: Point,
  via: Via[] = [],
  lean: [number, number] = [0, 0]
): { path: string; spots: Point[] } {
  if (target.y > source.y) return draw(source, segments(source, target, via, lean));
  return draw(source, climb([source, ...via, target], lean));
}

/** Thinnest and widest edge line, px. */
const EDGE_WIDTH: [number, number] = [1.5, 2.5];

/** How many tenfold steps below the busiest edge still get wider than the thinnest. */
const WIDTH_DECADES = 3;

/**
 * The width of an edge by its rate: the busiest edge drawn is widest, and each tenfold
 * step below it a third of the way thinner, down to the thinnest.
 */
export function edgeWidth(rate: number, maxRate: number): number {
  const [thin, wide] = EDGE_WIDTH;
  if (!(maxRate > 0) || !(rate > 0)) return thin;
  const share = Math.log10(Math.min(rate, maxRate) / maxRate) / WIDTH_DECADES + 1;
  return thin + (wide - thin) * Math.max(share, 0);
}

/**
 * Length and width of an arrowhead on a line `width` px wide, within `arrow`, the room the
 * layout keeps for it beside the others arriving on its target: the thinnest line gets
 * 85% of it, the widest all of it. Longer, a leaning arrowhead would reach its neighbour.
 */
export function arrowSize(arrow: number, width: number): { length: number; width: number } {
  const [thin, wide] = EDGE_WIDTH;
  const grow = Math.min(Math.max((width - thin) / (wide - thin), 0), 1);
  const length = arrow * (0.85 + 0.15 * grow);
  return { length, width: 0.84 * length };
}

/**
 * An edge as TrafficEdgeView draws it, `width` px wide: its line, its arrowhead and places
 * for its rate.
 */
export function drawRoute({ from, tip, via, arrow, ends }: Route, width = EDGE_WIDTH[0]) {
  const down = tip.y > from.y ? 1 : -1;
  const lean = ends[1];
  const n = Math.hypot(1, lean);
  const d = { x: lean / n, y: down / n };
  const size = arrowSize(arrow, width);
  // The line stops a pixel inside the arrowhead, so it neither blunts the tip nor shows a
  // gap.
  const stop = size.length - 1;
  const base = { x: tip.x - d.x * stop, y: tip.y - d.y * stop };
  const { path, spots } = edgePath(from, base, via, ends);
  // The arrowhead points the way the line comes in.
  const back = { x: tip.x - d.x * size.length, y: tip.y - d.y * size.length };
  const side = { x: (-d.y * size.width) / 2, y: (d.x * size.width) / 2 };
  const head = `M ${f(back.x - side.x)},${f(back.y - side.y)} L ${f(tip.x)},${f(tip.y)} L ${f(
    back.x + side.x
  )},${f(back.y + side.y)} Z`;
  return { path, head, spots };
}

/** The path of an edge, and places for its label along its middle parts first. */
function draw(source: Point, parts: Segment[]) {
  let path = `M ${f(source.x)},${f(source.y)}`;
  for (const { a, c1, c2, b } of parts)
    path +=
      a.x === b.x && c1.x === a.x && c2.x === b.x
        ? ` L ${f(b.x)},${f(b.y)}`
        : ` C ${f(c1.x)},${f(c1.y)} ${f(c2.x)},${f(c2.y)} ${f(b.x)},${f(b.y)}`;
  const spots: { p: Point; rank: number }[] = [];
  const middle = (parts.length - 1) / 2;
  parts.forEach((part, i) => {
    const off = Math.abs(i - middle);
    [0.5, 0.3, 0.7, 0.15, 0.85].forEach((t, k) =>
      spots.push({ p: bezier(part, t), rank: off + 100 * Math.ceil(k / 2) })
    );
  });
  spots.sort((p, q) => p.rank - q.rank);
  return { path, spots: spots.map(s => s.p) };
}

interface Segment {
  a: Point;
  c1: Point;
  c2: Point;
  b: Point;
}

/**
 * The cubics of a forward edge: one monotone curve through its points, x as a function
 * of y (d3's curveMonotoneY). It leaves and reaches its ends leaning `lead` and `lean`,
 * crosses a point no steeper than its `slope`, heads straight down wherever it turns,
 * and never overshoots a point.
 */
function segments(
  source: Point,
  target: Point,
  via: Via[],
  [lead, lean]: [number, number] = [0, 0]
): Segment[] {
  const pts: Via[] = [source, ...via.filter(p => p.y > source.y && p.y < target.y), target];
  const slope = (a: Point, b: Point) => (b.x - a.x) / (b.y - a.y);
  const tangent = pts.map((p, k) => {
    if (k === 0) return lead;
    if (k === pts.length - 1) return lean;
    const [s0, s1] = [slope(pts[k - 1], p), slope(p, pts[k + 1])];
    if (s0 * s1 <= 0) return 0;
    const [h0, h1] = [p.y - pts[k - 1].y, pts[k + 1].y - p.y];
    const m = (3 * (h0 + h1)) / ((2 * h1 + h0) / s0 + (h1 + 2 * h0) / s1);
    return p.slope === undefined ? m : clamp(m, [-p.slope, p.slope]);
  });
  return pts.slice(1).map((b, i) => {
    const a = pts[i];
    const h = b.y - a.y;
    // Where it heads straight down, a longer handle, as in React Flow's bezier.
    const [ha, hb] = [tangent[i], tangent[i + 1]].map(m => (m ? h / 3 : h / 2));
    return {
      a,
      c1: { x: a.x + ha * tangent[i], y: a.y + ha },
      c2: { x: b.x - hb * tangent[i + 1], y: b.y - hb },
      b,
    };
  });
}

/** The same curve, climbing: through points from the bottom up, `lean` as dx per unit up. */
function climb(points: Via[], lean: [number, number] = [0, 0]): Segment[] {
  const flip = <P extends Via>(p: P): P => ({ ...p, y: -p.y });
  const [first, last] = [points[0], points[points.length - 1]];
  return segments(flip(first), flip(last), points.slice(1, -1).map(flip), lean).map(s => ({
    a: flip(s.a),
    c1: flip(s.c1),
    c2: flip(s.c2),
    b: flip(s.b),
  }));
}

function bezier({ a, c1, c2, b }: Segment, t: number): Point {
  const k = [(1 - t) ** 3, 3 * (1 - t) ** 2 * t, 3 * (1 - t) * t * t, t ** 3];
  return {
    x: k[0] * a.x + k[1] * c1.x + k[2] * c2.x + k[3] * b.x,
    y: k[0] * a.y + k[1] * c1.y + k[2] * c2.y + k[3] * b.y,
  };
}

/** Points along a cubic, about `step` px apart at most. */
const sampleBy = (s: Segment, step: number) => {
  // By the length between its control points, which a cubic is never longer than.
  const len =
    Math.hypot(s.c1.x - s.a.x, s.c1.y - s.a.y) +
    Math.hypot(s.c2.x - s.c1.x, s.c2.y - s.c1.y) +
    Math.hypot(s.b.x - s.c2.x, s.b.y - s.c2.y);
  const n = Math.max(2, Math.ceil(len / step));
  return Array.from({ length: n + 1 }, (_, i) => bezier(s, i / n));
};

const sampleSegment = (s: Segment) => sampleBy(s, 4);
