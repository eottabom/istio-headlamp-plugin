/**
 * PromQL for the Traffic Map, from Istio's standard metrics.
 *
 * Kept free of Headlamp and React imports so it can be tested without a cluster.
 *
 * ztunnel reports TCP bytes (istio_tcp_*); sidecars and gateways report TCP bytes
 * the same way and HTTP bytes apart (istio_request_bytes, istio_response_bytes). The
 * destination's report sees every flow into a mesh workload, with the security policy
 * it used. A source report is kept only for a workload pair no destination reports in
 * any of these metrics (flows leaving the mesh, or going to a waypoint), with `unless`:
 * a sidecar calling an ambient workload over HTTP reports HTTP bytes, while the
 * destination's ztunnel reports TCP bytes, and the flow must still count once. The
 * reporter is kept with the policy: a sidecar source always says `unknown`, while a
 * destination saying `unknown` is ztunnel taking plaintext in.
 *
 * Waypoints report with reporter="waypoint", which is not read: behind a waypoint the
 * map draws client -> waypoint -> service.
 *
 * rate() drops the metric name, and the sent and received bytes of one flow then share
 * every label, which Prometheus refuses in one vector: each metric is computed apart,
 * tagged with label_replace, and summed.
 *
 * The cluster of each end is kept: in a mesh of several clusters, a peer in another
 * one is drawn apart from the workloads of this one, whatever its name.
 *
 * Aggregation and filtering happen in Prometheus: a refresh costs one query whatever
 * the size of the cluster.
 */

/** The byte metrics the map reads; a Prometheus is used only once it has them. */
export const BYTES = [
  'istio_tcp_sent_bytes_total',
  'istio_tcp_received_bytes_total',
  'istio_request_bytes_sum',
  'istio_response_bytes_sum',
];

/** Rate windows, shortest first. */
export const WINDOWS = ['1m', '5m', '15m', '1h'] as const;
export type Window = (typeof WINDOWS)[number];
export const DEFAULT_WINDOW: Window = '5m';

const WL =
  'source_workload_namespace, source_workload, destination_workload_namespace, destination_workload';
const NS = 'source_workload_namespace, destination_workload_namespace';
/** Istio's cluster ID of each end. */
const CLUSTERS = 'source_cluster, destination_cluster';
/** The `app` label of each end, kept so the map can group workloads by app. */
const APPS = 'source_app, destination_app';
/** The policy, and who reported it: `unknown` means plaintext only from a destination. */
const POLICY = 'connection_security_policy, reporter';

/** Escape a value for a PromQL label matcher. */
export const esc = (s: string) => s.replace(/\\/g, '\\\\').replace(/"/g, '\\"');

/** A regex matching exactly these values, escaped for a PromQL `=~` matcher. */
export const anyOf = (values: string[]) =>
  esc(values.map(v => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'));

/** Selectors to read: `inner` gets the label matchers each selector adds. */
type Scope = (inner: (matchers: string) => string) => string;

/**
 * Every flow, or the flows that start or end in one of `namespaces`: two selectors
 * joined with `or`, which drops the series both return.
 */
const scoped =
  (namespaces: string[]): Scope =>
  inner => {
    if (!namespaces.length) return inner('');
    const ns = anyOf(namespaces);
    return (
      `(${inner(`, source_workload_namespace=~"${ns}"`)} or ` +
      `${inner(`, destination_workload_namespace=~"${ns}"`)})`
    );
  };

/** One reporter's bytes per second, per workload pair and policy, each metric tagged. */
function reported(reporter: string, window: string, scope: Scope): string {
  const by = `${WL}, ${CLUSTERS}, ${APPS}, ${POLICY}`;
  const one = (metric: string) =>
    `label_replace(${scope(
      m => `sum by (${by}) (rate(${metric}{reporter="${reporter}"${m}}[${window}]))`
    )}, "m", "${metric}", "", "")`;
  return `(${BYTES.map(one).join(' or ')})`;
}

/**
 * Destination reports, and source reports of the pairs no destination reports. `tag`
 * labels workload pairs before they are summed.
 */
function flows(by: string, window: string, scope: Scope, tag?: (pairs: string) => string): string {
  const dst = reported('destination', window, scope);
  const src = reported('source', window, scope);
  const pairs = `${dst} or (${src} unless on (${WL}, ${CLUSTERS}) ${dst})`;
  return `sum by (${by}) (${tag ? tag(`(${pairs})`) : pairs})`;
}

/** Bytes per second between namespaces. */
export function namespaceTrafficQuery(window: Window = DEFAULT_WINDOW): string {
  return flows(`${NS}, ${CLUSTERS}, ${POLICY}`, window, scoped([]));
}

/**
 * Bytes per second of the workloads of `namespaces` (none: of the whole cluster), with
 * peers in any namespace.
 */
export function workloadTrafficQuery(namespaces: string[], window = DEFAULT_WINDOW): string {
  return flows(`${WL}, ${CLUSTERS}, ${APPS}, ${POLICY}`, window, scoped(namespaces));
}

/** The history of a node: the last 24 h, a point every 10 minutes. */
export const HISTORY = { seconds: 24 * 3600, step: 600, window: '10m' } as const;

/**
 * The range of the history at `nowMs`, in seconds. On the step grid, as VictoriaMetrics
 * moves a range onto it, and ending on the last step passed: a step ahead of now would
 * give rate() part of its window, and Prometheus would still divide by all of it. The
 * panel draws the map's rates as a point at now after it (withNow).
 */
export function historyRange(nowMs: number): { start: number; end: number; step: number } {
  const end = Math.floor(nowMs / 1000 / HISTORY.step) * HISTORY.step;
  return { start: end - HISTORY.seconds, end, step: HISTORY.step };
}

/** A node the history can be read for: a namespace, a workload or an app. */
export interface HistoryTarget {
  namespace: string;
  workload?: string;
  app?: string;
  /**
   * When the map reads only the flows of some namespaces and the node is outside them:
   * those namespaces, the only peers the map shows it.
   */
  peers?: string[];
}

/**
 * The matchers that pick the flows of `target` on one side, `source` or `destination`.
 * Alone, the other end is kept to the target's peers.
 */
function endOf(target: HistoryTarget, side: 'source' | 'destination', alone = true): string {
  const other = side === 'source' ? 'destination' : 'source';
  const ns = `, ${side}_workload_namespace="${esc(target.namespace)}"`;
  const peers =
    alone && target.peers?.length ? `, ${other}_workload_namespace=~"${anyOf(target.peers)}"` : '';
  if (target.workload) return `${ns}, ${side}_workload="${esc(target.workload)}"${peers}`;
  if (target.app) return `${ns}, ${side}_app="${esc(target.app)}"${peers}`;
  return `${ns}${peers}`;
}

/**
 * Labels `self="1"` the flows whose `side` end has the name of `target`, such as replicas
 * of a StatefulSet talking to each other or a namespace's own traffic. The map draws no
 * edge from a node to itself, but draws one between namesakes of two clusters, so the
 * parser leaves them out by their clusters. A workload's or app's name is joined into
 * one `peer` label, which the sum drops.
 */
function tagItself(target: HistoryTarget, side: 'source' | 'destination') {
  const name = target.workload ? 'workload' : target.app ? 'app' : null;
  const ns = `${side}_workload_namespace`;
  return (pairs: string) =>
    name
      ? `label_replace(label_join(${pairs}, "peer", "/", "${ns}", "${side}_${name}"), ` +
        `"self", "1", "peer", "${anyOf([`${target.namespace}/${target.workload ?? target.app}`])}")`
      : `label_replace(${pairs}, "self", "1", "${ns}", "${anyOf([target.namespace])}")`;
}

/**
 * In and Out of a node per security policy, reporter and clusters, for a range query: one
 * query, with a `dir` label, counted once as on the map.
 */
export function historyQuery(target: HistoryTarget): string {
  const side = (dir: 'in' | 'out') => {
    const [end, other] =
      dir === 'in' ? (['destination', 'source'] as const) : (['source', 'destination'] as const);
    const m = endOf(target, end);
    const by = `${POLICY}, ${CLUSTERS}, self`;
    const sum = flows(by, HISTORY.window, inner => inner(m), tagItself(target, other));
    return `label_replace(${sum}, "dir", "${dir}", "", "")`;
  };
  return `${side('in')} or ${side('out')}`;
}

/**
 * The flow from `from` to `to` per security policy, reporter and clusters, for a range
 * query: what an edge carries, counted once as on the map, tagged as the In of `to`.
 */
export function flowHistoryQuery(from: HistoryTarget, to: HistoryTarget): string {
  const m = endOf(from, 'source', false) + endOf(to, 'destination', false);
  const sum = flows(`${POLICY}, ${CLUSTERS}`, HISTORY.window, inner => inner(m));
  return `label_replace(label_replace(${sum}, "dir", "in", "", ""), "edge", "true", "", "")`;
}

/**
 * The Istio cluster ID of the cluster whose Prometheus answers: the cluster of the
 * reporter's end, which is the proxy's own. No namespace filter and no rate(), so idle
 * workloads count too; a source and a destination report come back as two series.
 */
export function clusterIdQuery(): string {
  const of = (end: 'source' | 'destination') =>
    `group by (${end}_cluster) ({__name__=~"${BYTES.join('|')}", reporter="${end}"})`;
  return `${of('source')} or ${of('destination')}`;
}
