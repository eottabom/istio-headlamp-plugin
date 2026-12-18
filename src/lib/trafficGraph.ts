/**
 * Flows -> the nodes and edges of the Traffic Map, before
 * layout. Two levels, like Headlamp's Map: the namespaces, or the workloads of the
 * selected namespaces, with every other peer folded into its namespace.
 *
 * Options keep busy clusters readable: grouping by workload or by app, folding the
 * peers of a node that has many, and hiding small flows. The graph counts the flows
 * these hide, so the map can say so.
 *
 * Kept free of Headlamp and React imports so it can be tested without a cluster.
 */
import { Flow, isOutside, isRemote, OUTSIDE_IN, remoteCluster, Security } from './trafficParse';
import type { HistoryTarget } from './trafficQuery';

export type EdgeKind = Security;

/**
 * namespace: peers outside the selected namespaces fold into their namespace;
 * workload: they stay workloads; app: workloads are replaced by their `app` label.
 */
export type GroupBy = 'namespace' | 'workload' | 'app';

export interface TrafficNode {
  id: string;
  kind: 'namespace' | 'workload' | 'outside-in' | 'outside-out' | 'remote' | 'fold';
  name: string;
  /** The namespace of a workload, drawn as a box around it. */
  namespace?: string;
  /** Workloads folded into a namespace node, or peers folded into a fold node. */
  count?: number;
  /** A workload node that stands for an app (`ns/app=label`). */
  app?: boolean;
  /** A namespace drawn as a box around its workloads, selected by clicking the box. */
  opened?: boolean;
  /** A fold node: the node whose peers it holds, on which side, and those peers. */
  foldOf?: { node: string; side: 'in' | 'out'; peers: string[] };
}

export interface TrafficEdge {
  id: string;
  source: string;
  target: string;
  kind: EdgeKind;
  /** Bytes per second. */
  rate: number;
}

/** Flows not drawn on their own: merged into a fold node, or hidden as small. */
export interface Hidden {
  folded: number;
  small: number;
}

export interface TrafficGraph {
  nodes: TrafficNode[];
  edges: TrafficEdge[];
  hidden: Hidden;
}

export interface GraphView {
  /** Selected namespaces; none: the whole cluster. */
  namespaces: Set<string>;
  kinds: Set<EdgeKind>;
  groupBy?: GroupBy;
  /** Fold the peers of a node, on one side, when it has more than this many; 0: off. */
  foldOver?: number;
  /** Fold nodes the viewer opened, by foldId. */
  unfolded?: Set<string>;
  /** Hide an edge under this share of the traffic of both its ends, e.g. 0.01; 0: off. */
  minShare?: number;
}

export const FOLD_OVER = 10;
export const MIN_SHARE = 0.01;
export const foldId = (node: string, side: 'in' | 'out') => `fold:${side}:${node}`;

const namespaceOf = (peer: string) => peer.split('/')[0];

/** An app node's id, `ns/app=name`: `=` is not allowed in workload names. */
const APP = '/app=';
export const isApp = (id: string) => id.includes(APP);

/**
 * Group By until the viewer picks one: namespaces for the whole cluster, so opening
 * the map does not read every workload pair; workloads once namespaces are selected.
 */
export const defaultGroupBy = (namespaces: string[]): GroupBy =>
  namespaces.length ? 'workload' : 'namespace';

/** What the map reads: namespace pairs, or workload pairs (of the selection, or all). */
export function levelOf(view: GraphView): 'namespace' | 'workload' {
  return !view.namespaces.size && (view.groupBy ?? 'namespace') === 'namespace'
    ? 'namespace'
    : 'workload';
}

/** A peer as drawn: grouped by namespace, peers outside the selection fold into it. */
export function shownAs(peer: string, view: GraphView): string {
  if (isOutside(peer) || isRemote(peer) || (view.groupBy ?? 'namespace') !== 'namespace') {
    return peer;
  }
  return view.namespaces.has(namespaceOf(peer)) ? peer : namespaceOf(peer);
}

/** Grouped by app, `ns/workload` becomes `ns/app=label` when the workload has the label. */
function appOf(peer: string, label: string | undefined, view: GraphView): string {
  return view.groupBy === 'app' && label && peer.includes('/')
    ? `${namespaceOf(peer)}${APP}${label}`
    : peer;
}

/** The two nodes a flow is drawn between, before Fold and Hide. */
function drawnEnds(f: Flow, view: GraphView): [string, string] {
  return [
    shownAs(appOf(f.source, f.sourceApp, view), view),
    shownAs(appOf(f.target, f.targetApp, view), view),
  ];
}

/**
 * The nodes a flow is drawn between, as the map, the panel and the cards count it; null
 * where its kind is hidden or it stays inside one node: a loop says nothing.
 */
function drawnFlow(f: Flow, view: GraphView): [string, string] | null {
  if (!view.kinds.has(f.security)) return null;
  const ends = drawnEnds(f, view);
  return ends[0] === ends[1] ? null : ends;
}

function nodeOf(id: string): TrafficNode {
  if (isOutside(id)) {
    return { id, kind: id === OUTSIDE_IN ? 'outside-in' : 'outside-out', name: 'Outside the mesh' };
  }
  // Named by its Istio cluster ID, which may differ from Headlamp's name for it.
  if (isRemote(id)) return { id, kind: 'remote', name: remoteCluster(id) };
  if (isApp(id)) {
    const [namespace, name] = id.split(APP);
    return { id, kind: 'workload', name, namespace, app: true };
  }
  if (!id.includes('/')) return { id, kind: 'namespace', name: id };
  const [namespace, name] = id.split('/');
  return { id, kind: 'workload', name, namespace };
}

export function buildGraph(flows: Flow[], view: GraphView): TrafficGraph {
  const nodes = new Map<string, TrafficNode>();
  const folded = new Map<string, Set<string>>();
  const edges = new Map<string, TrafficEdge>();

  const add = (f: Flow) => {
    const kind = f.security;
    const drawn = drawnFlow(f, view);
    if (!drawn) return;
    const [s, t] = drawn;
    const source = appOf(f.source, f.sourceApp, view);
    const target = appOf(f.target, f.targetApp, view);
    for (const [peer, id] of [
      [source, s],
      [target, t],
    ]) {
      if (!nodes.has(id)) nodes.set(id, nodeOf(id));
      if (peer !== id) folded.set(id, (folded.get(id) ?? new Set()).add(peer));
    }
    const id = `${s}>${t}:${kind}`;
    const e = edges.get(id) ?? { id, source: s, target: t, kind, rate: 0 };
    e.rate += f.bytesPerSec;
    edges.set(id, e);
  };

  flows.forEach(add);
  for (const [id, peers] of folded) nodes.get(id)!.count = peers.size;
  const hidden: Hidden = {
    small: view.minShare ? hideSmallShares(edges, view.minShare) : 0,
    folded: view.foldOver ? foldPeers(nodes, edges, view) : 0,
  };

  // Nodes left without edges by the options above are dropped with them.
  const linked = new Set([...edges.values()].flatMap(e => [e.source, e.target]));
  return {
    nodes: [...nodes.values()].filter(n => linked.has(n.id)),
    edges: [...edges.values()],
    hidden,
  };
}

/**
 * Drop the edges small for both their ends: under `share` of what the source sends
 * and of what the target receives. A small flow to a quiet node is most of its
 * traffic, so it stays. Returns how many were dropped.
 */
function hideSmallShares(edges: Map<string, TrafficEdge>, share: number): number {
  const sent = new Map<string, number>();
  const received = new Map<string, number>();
  for (const e of edges.values()) {
    sent.set(e.source, (sent.get(e.source) ?? 0) + e.rate);
    received.set(e.target, (received.get(e.target) ?? 0) + e.rate);
  }
  let dropped = 0;
  for (const [id, e] of edges) {
    if (e.rate < share * sent.get(e.source)! && e.rate < share * received.get(e.target)!) {
      edges.delete(id);
      dropped++;
    }
  }
  return dropped;
}

/**
 * Fold the peers of busy nodes into one node per side, busiest first. Workloads of
 * the selected namespaces are never folded, so their own map stays readable. Returns
 * how many edges were merged into the edges of fold nodes.
 */
function foldPeers(
  nodes: Map<string, TrafficNode>,
  edges: Map<string, TrafficEdge>,
  view: GraphView
): number {
  const foldable = (id: string) => {
    const n = nodes.get(id)!;
    return n.kind !== 'fold' && !(n.kind === 'workload' && view.namespaces.has(n.namespace!));
  };
  /** The edges of `node` on one side, to peers that may fold, and those peers. */
  const sideOf = (node: string, side: 'in' | 'out') => {
    const own = [...edges.values()].filter(e =>
      side === 'out'
        ? e.source === node && foldable(e.target)
        : e.target === node && foldable(e.source)
    );
    return { own, peers: new Set(own.map(e => (side === 'out' ? e.target : e.source))) };
  };
  const sides = [...nodes.keys()]
    .flatMap(node => (['in', 'out'] as const).map(side => ({ node, side })))
    .map(s => ({ ...s, size: sideOf(s.node, s.side).peers.size }))
    .sort((a, b) => b.size - a.size || a.node.localeCompare(b.node));

  let merged = 0;
  for (const { node, side } of sides) {
    // Recomputed: peers already moved into another fold node no longer count.
    const { own, peers } = sideOf(node, side);
    const id = foldId(node, side);
    if (peers.size <= view.foldOver! || view.unfolded?.has(id)) continue;
    for (const e of own) {
      edges.delete(e.id);
      const [s, t] = side === 'out' ? [node, id] : [id, node];
      const eid = `${s}>${t}:${e.kind}`;
      const f = edges.get(eid) ?? { id: eid, source: s, target: t, kind: e.kind, rate: 0 };
      f.rate += e.rate;
      edges.set(eid, f);
    }
    merged += own.length;
    const allNamespaces = [...peers].every(p => nodes.get(p)?.kind === 'namespace');
    nodes.set(id, {
      id,
      kind: 'fold',
      name: `${peers.size} ${allNamespaces ? 'namespaces' : 'peers'}`,
      count: peers.size,
      foldOf: { node, side, peers: [...peers].sort() },
    });
  }
  return merged;
}

/** Same nodes and edges: only the rates moved, so the layout can stay. */
export function structureKey(g: TrafficGraph): string {
  return [...g.nodes.map(n => n.id).sort(), '|', ...g.edges.map(e => e.id).sort()].join(',');
}

/**
 * The selected node, its neighbours and its edges; everything else is faded. A
 * selection no longer drawn (folded, grouped or filtered away) fades nothing.
 */
export function neighbourhood(g: TrafficGraph, selected: string | null) {
  if (!selected) return null;
  // A namespace drawn as a box stands for its workloads.
  const own = new Set(
    g.nodes.some(n => n.id === selected)
      ? [selected]
      : g.nodes.filter(n => n.kind === 'workload' && n.namespace === selected).map(n => n.id)
  );
  if (!own.size) return null;
  const nodes = new Set(own);
  const edges = new Set<string>();
  for (const e of g.edges) {
    if (!own.has(e.source) && !own.has(e.target)) continue;
    edges.add(e.id);
    nodes.add(e.source).add(e.target);
  }
  return { nodes, edges };
}

/** A namespace drawn as a box, as a node of its own for the panel; null if not drawn. */
export function openedNamespace(g: TrafficGraph, namespace: string): TrafficNode | null {
  const count = g.nodes.filter(n => n.kind === 'workload' && n.namespace === namespace).length;
  if (!count || g.nodes.some(n => n.id === namespace)) return null;
  return { id: namespace, kind: 'namespace', name: namespace, count, opened: true };
}

/** The selected edge and its two ends; everything else is faded, as for a node. */
export function edgeFocus(g: TrafficGraph, edgeId: string | null) {
  const e = edgeId ? g.edges.find(x => x.id === edgeId) : undefined;
  if (!e) return null;
  return { nodes: new Set([e.source, e.target]), edges: new Set([e.id]) };
}

/** What a selection or a hover brings forward: some nodes and edges. */
export interface Near {
  nodes: Set<string>;
  edges: Set<string>;
}

/**
 * The map drawn with only what is near the selection, to be laid out again on its own.
 * What was hidden is still counted against the whole map.
 */
export function focusGraph(g: TrafficGraph, near: Near | null): TrafficGraph {
  if (!near) return g;
  return {
    nodes: g.nodes.filter(n => near.nodes.has(n.id)),
    edges: g.edges.filter(e => near.edges.has(e.id)),
    hidden: g.hidden,
  };
}

/**
 * The nodes walked to, each a peer of the one before, ending with `id`: a step back
 * along the trail cuts it there, and a node off it starts a new one.
 */
export function walkTo(trail: string[], id: string, g: TrafficGraph): string[] {
  const at = trail.indexOf(id);
  if (at >= 0) return trail.slice(0, at + 1);
  const last = trail[trail.length - 1];
  return last && neighbourhood(g, last)?.nodes.has(id) ? [...trail, id] : [id];
}

/**
 * The node a peer of the panel is drawn as: itself, or the fold node that holds it on
 * the side of `from`. Null when it is not on the map (hidden, or filtered out).
 */
export function drawnNode(g: TrafficGraph, peer: string, from: string): string | null {
  if (g.nodes.some(n => n.id === peer)) return peer;
  const fold = g.nodes.find(n => n.foldOf?.node === from && n.foldOf.peers.includes(peer));
  return fold?.id ?? null;
}

/** A node Find lists: drawn, or held by `fold`, a fold node drawn in its place. */
export interface Findable {
  node: TrafficNode;
  fold?: TrafficNode;
}

/**
 * The nodes Find can reach: those drawn, and the peers held by fold nodes, each once (by
 * the first fold node that holds it). Fold nodes themselves are not listed.
 */
export function findable(g: TrafficGraph): Findable[] {
  const listed = new Set(g.nodes.map(n => n.id));
  const found: Findable[] = g.nodes.filter(n => n.kind !== 'fold').map(node => ({ node }));
  for (const fold of g.nodes) {
    for (const peer of fold.foldOf?.peers ?? []) {
      if (listed.has(peer)) continue;
      listed.add(peer);
      found.push({ node: nodeOf(peer), fold });
    }
  }
  return found;
}

/** What a node exchanges with one peer, for one security, summed. */
export interface PeerRow {
  peer: string;
  kind: EdgeKind;
  /** Bytes per second. */
  rate: number;
}

export interface NodeTraffic {
  in: PeerRow[];
  out: PeerRow[];
  inRate: number;
  outRate: number;
  /** An app node or an opened namespace: the workloads it stands for. */
  workloads: string[];
}

/** Bytes per second of each security in `rows`: a column of the panel, or an edge. */
export function bySecurity(rows: { kind: EdgeKind; rate: number }[]): Record<EdgeKind, number> {
  const rates: Record<EdgeKind, number> = { mtls: 0, 'no-mtls': 0, unknown: 0 };
  for (const r of rows) rates[r.kind] += r.rate;
  return rates;
}

const byRate = <T extends { rate: number }>(rows: Iterable<T>) =>
  [...rows].sort((a, b) => b.rate - a.rate);

/**
 * The traffic of a node, peer by peer, with the security chips shown and before Fold
 * and Hide, so the panel lists what the map leaves out. A fold node gets the peers it
 * holds, on its side, with what they exchange with the node they were folded from.
 */
export function nodeTraffic(flows: Flow[], view: GraphView, node: TrafficNode): NodeTraffic {
  const rows = { in: new Map<string, PeerRow>(), out: new Map<string, PeerRow>() };
  const workloads = new Set<string>();
  const add = (side: 'in' | 'out', peer: string, kind: EdgeKind, rate: number) => {
    const key = `${peer}|${kind}`;
    const row = rows[side].get(key) ?? { peer, kind, rate: 0 };
    row.rate += rate;
    rows[side].set(key, row);
  };
  const fold = node.foldOf;
  const members = new Set(fold?.peers);
  // An opened namespace: its workloads are the node, and traffic between them is not counted.
  const self = (drawn: string) =>
    drawn === node.id || (!!node.opened && drawn.includes('/') && namespaceOf(drawn) === node.id);
  for (const f of flows) {
    const drawn = drawnFlow(f, view);
    if (!drawn) continue;
    const [s, t] = drawn;
    if (fold) {
      if (fold.side === 'out' && s === fold.node && members.has(t))
        add('out', t, f.security, f.bytesPerSec);
      if (fold.side === 'in' && t === fold.node && members.has(s))
        add('in', s, f.security, f.bytesPerSec);
      continue;
    }
    if ((node.app || node.opened) && self(s)) workloads.add(f.source);
    if ((node.app || node.opened) && self(t)) workloads.add(f.target);
    if (self(s) && self(t)) continue;
    if (self(t)) add('in', s, f.security, f.bytesPerSec);
    if (self(s)) add('out', t, f.security, f.bytesPerSec);
  }
  const total = (m: Map<string, PeerRow>) => [...m.values()].reduce((n, r) => n + r.rate, 0);
  return {
    in: byRate(rows.in.values()),
    out: byRate(rows.out.values()),
    inRate: total(rows.in),
    outRate: total(rows.out),
    workloads: [...workloads].sort(),
  };
}

/** One flow behind an edge: the workloads (or namespaces) as Istio reports them. */
export interface FlowRow {
  source: string;
  target: string;
  kind: EdgeKind;
  /** Bytes per second. */
  rate: number;
}

/** The flows an edge stands for, biggest first: what a namespace, app or fold edge sums. */
export function edgeFlows(flows: Flow[], view: GraphView, g: TrafficGraph, edge: TrafficEdge) {
  const folds = new Map(g.nodes.filter(n => n.foldOf).map(n => [n.id, new Set(n.foldOf!.peers)]));
  const matches = (end: string, drawn: string) => end === drawn || !!folds.get(end)?.has(drawn);
  const rows = new Map<string, FlowRow>();
  for (const f of flows) {
    if (f.security !== edge.kind) continue;
    const [s, t] = drawnEnds(f, view);
    if (s === t || !matches(edge.source, s) || !matches(edge.target, t)) continue;
    const key = `${f.source}>${f.target}`;
    const row = rows.get(key) ?? { source: f.source, target: f.target, kind: f.security, rate: 0 };
    row.rate += f.bytesPerSec;
    rows.set(key, row);
  }
  return byRate(rows.values());
}

/**
 * What the 24 h history reads for a node; null for fold, outside and remote nodes. A node
 * outside the selected namespaces is drawn with its traffic with them only, and its
 * history reads that traffic only.
 */
export function historyTarget(node: TrafficNode, view: GraphView): HistoryTarget | null {
  if (node.kind !== 'namespace' && node.kind !== 'workload') return null;
  const namespace = node.kind === 'namespace' ? node.id : node.namespace!;
  const target: HistoryTarget =
    node.kind === 'namespace'
      ? { namespace }
      : node.app
      ? { namespace, app: node.name }
      : { namespace, workload: node.name };
  if (view.namespaces.size && !view.namespaces.has(namespace)) {
    target.peers = [...view.namespaces].sort();
  }
  return target;
}

/** The edge kinds, in the order of the filter chips, the legend, the rings and the panel's charts. */
export const EDGE_KINDS: EdgeKind[] = ['mtls', 'no-mtls', 'unknown'];

/** What a node's card shows: the totals of its side panel. */
export interface NodeTotals {
  /** Bytes per second. */
  inRate: number;
  outRate: number;
  /** Bytes per second of each security, in and out together. */
  security: Record<EdgeKind, number>;
}

/**
 * The totals of each node, counted as its panel counts them (nodeTraffic): with the
 * security chips shown, before Fold and Hide, so a card and its panel agree. One pass
 * over the flows for all nodes, where nodeTraffic would take one per node.
 */
export function nodeTotals(
  flows: Flow[],
  view: GraphView,
  nodes: TrafficNode[]
): Map<string, NodeTotals> {
  const totals = new Map<string, NodeTotals>();
  for (const n of nodes)
    totals.set(n.id, { inRate: 0, outRate: 0, security: { mtls: 0, 'no-mtls': 0, unknown: 0 } });
  const add = (id: string | undefined, side: 'in' | 'out', kind: EdgeKind, rate: number) => {
    const t = id === undefined ? undefined : totals.get(id);
    if (!t) return;
    if (side === 'in') t.inRate += rate;
    else t.outRate += rate;
    t.security[kind] += rate;
  };
  // A fold node holds the peers of one node on one side: by `side:node`.
  const folds = new Map(
    nodes
      .filter(n => n.foldOf)
      .map(n => [
        `${n.foldOf!.side}:${n.foldOf!.node}`,
        { id: n.id, peers: new Set(n.foldOf!.peers) },
      ])
  );
  for (const f of flows) {
    const drawn = drawnFlow(f, view);
    if (!drawn) continue;
    const [s, t] = drawn;
    add(t, 'in', f.security, f.bytesPerSec);
    add(s, 'out', f.security, f.bytesPerSec);
    const out = folds.get(`out:${s}`);
    if (out?.peers.has(t)) add(out.id, 'out', f.security, f.bytesPerSec);
    const into = folds.get(`in:${t}`);
    if (into?.peers.has(s)) add(into.id, 'in', f.security, f.bytesPerSec);
  }
  return totals;
}
