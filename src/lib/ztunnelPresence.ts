/**
 * Whether a ztunnel runs in a cluster, as the Pod Mesh badge reads it. Kept
 * free of Headlamp and React imports so the rules can be tested without them.
 */
import type { ListState } from './access';

/**
 * `not-ready`: ztunnel DaemonSets exist, but every one reports no ready Pod.
 * `checking`: the DaemonSet lists, or the search for istiod's namespace, have
 * not all answered yet. `unknown`: they answered, but could have missed one
 * (refused, or cut by cluster settings).
 */
export type ZtunnelPresence = 'found' | 'not-ready' | 'missing' | 'checking' | 'unknown';

interface DaemonSetLike {
  metadata?: { name?: string; namespace?: string; labels?: Record<string, string> };
  status?: { numberReady?: number };
  /** Headlamp's KubeObject keeps the object as Kubernetes returned it here. */
  jsonData?: DaemonSetLike;
}

/**
 * A ztunnel DaemonSet. Istio lets it run in any namespace (the ztunnel
 * chart's release namespace, istiod's `trustedZtunnelNamespace`). The chart
 * labels it `app.kubernetes.io/name: ztunnel` from 1.24, and from 1.25 names
 * it by `resourceName`, else the release name; before 1.24 it is always
 * `ztunnel`. See manifests/charts/ztunnel/templates/daemonset.yaml and
 * _helpers.tpl at the 1.23.0, 1.24.0 and 1.25.0 tags.
 */
export function isZtunnelDaemonSet(ds: DaemonSetLike): boolean {
  return (
    ds.metadata?.labels?.['app.kubernetes.io/name'] === 'ztunnel' || ds.metadata?.name === 'ztunnel'
  );
}

/**
 * An istio-cni DaemonSet. Its chart names it `istio-cni-node` and labels it
 * `k8s-app: istio-cni-node` in whatever namespace it is installed
 * (manifests/charts/istio-cni/templates/daemonset.yaml and _helpers.tpl at the
 * 1.23.0, 1.25.0 and 1.28.0 tags); any name starting `istio-cni` is kept, as
 * the search always did.
 */
export function isCniDaemonSet(ds: DaemonSetLike): boolean {
  return (
    ds.metadata?.labels?.['k8s-app'] === 'istio-cni-node' ||
    Boolean(ds.metadata?.name?.startsWith('istio-cni'))
  );
}

/**
 * The DaemonSet `match` picks, as it was listed (Headlamp's object, which a
 * page reads through `jsonData`), from the search next to istiod and the
 * cluster-wide list: the cluster-wide list alone once complete, as in
 * {@link ztunnelsFound}. One with a ready Pod, or no status yet, comes first:
 * an old one left behind may have none while the one in use runs.
 */
export function pickDaemonSet<T extends DaemonSetLike>(
  narrow: T[] | null | undefined,
  all: T[] | null | undefined,
  allComplete: boolean,
  match: (ds: DaemonSetLike) => boolean
): T | null {
  const found = (allComplete ? all ?? [] : [...(narrow ?? []), ...(all ?? [])]).filter(ds =>
    match(ds.jsonData ?? ds)
  );
  return found.find(ds => (ds.jsonData ?? ds).status?.numberReady !== 0) ?? found[0] ?? null;
}

/**
 * `found` as soon as one ztunnel DaemonSet reports a ready Pod, or has not
 * reported yet. `not-ready` and `missing` only once the cluster-wide list
 * came back whole: a DaemonSet left behind where the narrow search looks can
 * have no ready Pod while the one in use runs in another namespace.
 */
export function ztunnelPresence(inputs: {
  /** ztunnel DaemonSets found by any search. */
  found: DaemonSetLike[];
  /** The cluster-wide DaemonSet list. */
  clusterWide: ListState;
  /** A narrower search has not answered yet. */
  loading?: boolean;
}): ZtunnelPresence {
  // A DaemonSet that schedules no Pod, or whose Pods all crash, captures
  // nothing; a status not yet reported says nothing either way.
  if (inputs.found.some(ds => ds.status?.numberReady !== 0)) return 'found';
  if (inputs.clusterWide === 'complete') return inputs.found.length > 0 ? 'not-ready' : 'missing';
  return inputs.clusterWide === 'loading' || inputs.loading ? 'checking' : 'unknown';
}

/**
 * The ztunnel DaemonSets found. Once the cluster-wide list is whole it alone
 * decides: the narrow search's copy can still hold one the cluster-wide list
 * saw deleted. Until then both count, once each, since both lists can return
 * the same one as different objects.
 */
export function ztunnelsFound(
  narrow: DaemonSetLike | null | undefined,
  all: DaemonSetLike[] | null | undefined,
  allComplete = false
): DaemonSetLike[] {
  const found = new Map<string, DaemonSetLike>();
  for (const ds of allComplete ? all ?? [] : [narrow, ...(all ?? [])]) {
    if (!ds || !isZtunnelDaemonSet(ds)) continue;
    found.set(`${ds.metadata?.namespace}/${ds.metadata?.name}`, ds.jsonData ?? ds);
  }
  return [...found.values()];
}
