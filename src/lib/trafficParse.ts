/**
 * Prometheus responses of ./trafficQuery.ts -> flows.
 *
 * Kept free of Headlamp and React imports so it can be tested without a cluster.
 */

/**
 * Ends of a flow outside the mesh: an unknown source, an unknown destination. `@` is
 * not allowed in namespace names, so a namespace never takes these ids.
 */
export const OUTSIDE_IN = '@outside-in';
export const OUTSIDE_OUT = '@outside-out';
export const isOutside = (peer: string) => peer === OUTSIDE_IN || peer === OUTSIDE_OUT;

/**
 * A peer in another cluster of the mesh, by the cluster ID Istio reports: one node per
 * cluster. Its workloads are not looked up here, as a workload of the same name in
 * this cluster is another one.
 */
const REMOTE = '@cluster:';
export const remoteId = (cluster: string) => `${REMOTE}${cluster}`;
export const isRemote = (peer: string) => peer.startsWith(REMOTE);
export const remoteCluster = (peer: string) => peer.slice(REMOTE.length);

/** A peer as the panel names it. */
export function peerLabel(peer: string): string {
  if (isOutside(peer)) return 'Outside the mesh';
  return isRemote(peer) ? `Cluster ${remoteCluster(peer)}` : peer;
}

/**
 * The `connection_security_policy` of a flow. A destination knows it: a sidecar says
 * `mutual_tls` or `none`, ztunnel `mutual_tls` over HBONE and `unknown` for plaintext.
 * A sidecar source always says `unknown`, and ztunnel as a source says `mutual_tls` only
 * over HBONE. A source report is read only for flows no destination reports (leaving the
 * mesh, going to a waypoint, or to another cluster), and some of those are mTLS, so its
 * `unknown` is kept apart from plaintext.
 */
export type Security = 'mtls' | 'no-mtls' | 'unknown';

function securityOf(m: Labels): Security {
  const policy = m.connection_security_policy;
  if (policy === 'mutual_tls') return 'mtls';
  if (policy === 'none') return 'no-mtls';
  if (policy === 'unknown' && m.reporter === 'destination') return 'no-mtls';
  return 'unknown';
}

interface Ends {
  /** `namespace`, `namespace/workload`, OUTSIDE_IN, OUTSIDE_OUT or a remoteId. */
  source: string;
  target: string;
  /** The `app` label of each end, when the series has it. */
  sourceApp?: string;
  targetApp?: string;
}

export interface Flow extends Ends {
  security: Security;
  bytesPerSec: number;
}

type Labels = Record<string, string | undefined>;
interface Sample {
  metric?: Labels;
  value?: [number, string];
}

const unknown = (v: string | undefined) => !v || v === 'unknown';

/** One end of a series: `ns/workload` when it has workload labels, else `ns`. */
function peerOf(m: Labels, side: 'source' | 'destination', outside: string): string {
  const ns = m[`${side}_workload_namespace`];
  if (unknown(ns)) return outside;
  if (!(`${side}_workload` in m)) return ns!;
  const wl = m[`${side}_workload`];
  return unknown(wl) ? outside : `${ns}/${wl}`;
}

/** The cluster ID of a peer of the mesh whose cluster Istio did not report. */
const UNKNOWN_CLUSTER = 'unknown';

/**
 * Whether one end of a series is in the reporter's cluster, the one whose Prometheus
 * answers. With no cluster label on either end (one cluster, or an Istio that does not
 * report them), every end is taken as there; with one, only an end of the same cluster.
 */
function inReporterCluster(m: Labels, side: 'source' | 'destination'): boolean {
  const here = m[m.reporter === 'source' ? 'source_cluster' : 'destination_cluster'];
  const cluster = m[`${side}_cluster`];
  return (unknown(here) && unknown(cluster)) || cluster === here;
}

/**
 * One end, or a remoteId when it is not in the reporter's cluster: one of its cluster,
 * or of UNKNOWN_CLUSTER for a workload whose cluster Istio did not report.
 */
function endOf(m: Labels, side: 'source' | 'destination', outside: string): string {
  const peer = peerOf(m, side, outside);
  if (inReporterCluster(m, side)) return peer;
  const cluster = m[`${side}_cluster`];
  if (!unknown(cluster)) return remoteId(cluster!);
  return isOutside(peer) ? peer : remoteId(UNKNOWN_CLUSTER);
}

/** Both ends and the rate of a series; null for a zero rate or two unknown ends. */
function read(s: Sample): { m: Labels; rate: number; ends: Ends } | null {
  const m = s.metric ?? {};
  const rate = Number(s.value?.[1] ?? 0);
  const ends: Ends = {
    source: endOf(m, 'source', OUTSIDE_IN),
    target: endOf(m, 'destination', OUTSIDE_OUT),
  };
  if (!(rate > 0) || (isOutside(ends.source) && isOutside(ends.target))) return null;
  if (!unknown(m.source_app) && !isRemote(ends.source)) ends.sourceApp = m.source_app;
  if (!unknown(m.destination_app) && !isRemote(ends.target)) ends.targetApp = m.destination_app;
  return { m, rate, ends };
}

/** Series -> flows, one per pair and security. */
export function flowsFromResult(result: Sample[] | null | undefined): Flow[] {
  const flows = new Map<string, Flow>();
  for (const s of result ?? []) {
    const r = read(s);
    if (!r) continue;
    const security = securityOf(r.m);
    const key = `${r.ends.source}|${r.ends.target}|${security}`;
    const prev = flows.get(key);
    if (prev) prev.bytesPerSec += r.rate;
    else flows.set(key, { ...r.ends, security, bytesPerSec: r.rate });
  }
  return [...flows.values()];
}

/**
 * A clusterIdQuery answer -> the Istio cluster ID it names, or null: when it names none
 * (no cluster labels, or no traffic yet), or several (a Prometheus shared by clusters).
 */
export function clusterIdFromResult(result: Sample[] | null | undefined): string | null {
  const ids = new Set<string>();
  for (const s of result ?? []) {
    for (const v of [s.metric?.source_cluster, s.metric?.destination_cluster]) {
      if (!unknown(v)) ids.add(v!);
    }
  }
  return ids.size === 1 ? [...ids][0] : null;
}

/**
 * The selected cluster whose Istio cluster ID a remote peer names: only once every
 * cluster's ID is read (undefined until then), when exactly one has it, and it is not
 * `self`, the cluster of the map. A link then never shows and goes again.
 */
export function mapOfRemote(
  peer: string,
  ids: Record<string, string | null | undefined>,
  self: string
): string | null {
  if (!isRemote(peer)) return null;
  const id = remoteCluster(peer);
  if (id === UNKNOWN_CLUSTER) return null;
  if (Object.values(ids).some(v => v === undefined)) return null;
  const matches = Object.keys(ids).filter(c => ids[c] === id);
  return matches.length === 1 && matches[0] !== self ? matches[0] : null;
}

export function formatRate(bytesPerSec: number): string {
  const units = ['B/s', 'kB/s', 'MB/s', 'GB/s'];
  let v = bytesPerSec;
  let i = 0;
  while (v >= 1000 && i < units.length - 1) {
    v /= 1000;
    i++;
  }
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${units[i]}`;
}

/**
 * One point of a node's history: bytes per second of each security, as on the map. Null
 * when Prometheus has nothing for that time, so a chart leaves a gap.
 */
export interface HistoryPoint extends Record<Security, number | null> {
  /** Milliseconds since the epoch. */
  t: number;
}

export interface History {
  in: HistoryPoint[];
  out: HistoryPoint[];
}

interface RangeSample {
  metric?: Labels;
  values?: [number, string][];
}

/**
 * Whether a series of historyQuery or flowHistoryQuery is a flow the map draws for the
 * node or edge read. The query picks the ends by name only: the node must be the one of
 * this cluster, and so must both ends of an edge (`edge`). A flow of the node with itself
 * (`self`) is drawn only between two clusters.
 */
function drawnFlow(m: Labels, dir: 'in' | 'out'): boolean {
  const [end, peer] =
    dir === 'in' ? (['destination', 'source'] as const) : (['source', 'destination'] as const);
  if (!inReporterCluster(m, end)) return false;
  if (m.edge === 'true') return inReporterCluster(m, peer);
  return m.self !== '1' || !inReporterCluster(m, peer);
}

/**
 * A range query of historyQuery -> the In and Out points of every step from `start` to
 * `end` (seconds), oldest first. A series is read as the map reads a flow (drawnFlow,
 * securityOf); a security with no sample at a time Prometheus has others counts as 0.
 */
export function historyFromResult(
  result: RangeSample[] | null | undefined,
  range: { start: number; end: number; step: number }
): History {
  const sides = { in: new Map<number, HistoryPoint>(), out: new Map<number, HistoryPoint>() };
  for (const s of result ?? []) {
    const dir = s.metric?.dir;
    if (dir !== 'in' && dir !== 'out') continue;
    if (!drawnFlow(s.metric ?? {}, dir)) continue;
    const security = securityOf(s.metric ?? {});
    for (const [at, v] of s.values ?? []) {
      const rate = Number(v);
      if (!Number.isFinite(rate)) continue;
      const point = sides[dir].get(at) ?? { t: at * 1000, mtls: 0, 'no-mtls': 0, unknown: 0 };
      point[security] = (point[security] ?? 0) + rate;
      sides[dir].set(at, point);
    }
  }
  const steps = (m: Map<number, HistoryPoint>) => {
    const points: HistoryPoint[] = [];
    for (let at = range.start; at <= range.end; at += range.step) {
      points.push(m.get(at) ?? { t: at * 1000, mtls: null, 'no-mtls': null, unknown: null });
    }
    return points;
  };
  return { in: steps(sides.in), out: steps(sides.out) };
}

/**
 * The points of a history and one more at `at` (milliseconds): the rates the map read
 * for the same flows. The last step can be 10 minutes old, and a cluster a few minutes
 * old has no step with traffic yet. Nothing is added when `at` is not after the last
 * point.
 */
export function withNow(
  points: HistoryPoint[],
  at: number,
  rates: Record<Security, number>
): HistoryPoint[] {
  const last = points[points.length - 1];
  if (last && at <= last.t) return points;
  return [...points, { t: at, ...rates }];
}
