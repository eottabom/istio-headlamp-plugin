import { K8s } from '@kinvolk/headlamp-plugin/lib';
import { listCoverage, requestOf } from './readScope';
import { useCoveredList, useReadScope } from './useReadScope';
import {
  classesForClusters,
  GatewayClassLike,
  splitWaypoints,
  undecidedShown,
} from './waypointClass';

/**
 * The waypoints among `gateways`, judged by their GatewayClasses. Only the
 * screens that list waypoints read the classes, so `useMeshStatus` stays as
 * cheap for every other page. `cluster` is the page's, as for `useMeshStatus`,
 * and only its classes are listed: Headlamp v0.46 checks the apiVersion on the
 * first cluster of a list alone, so one without Gateway API would otherwise
 * leave every cluster's section undecided.
 * Recomputed each render: a few Gateways, and nothing memoised on stale state.
 */
export function useWaypoints(gateways: any[], cluster: string | undefined) {
  const { query, list } = useCoveredList(K8s.ResourceClasses.GatewayClass, { cluster });
  const { clusters: selected, limitFor } = useReadScope();
  const clusters = cluster ? [cluster] : selected;
  const request = requestOf(K8s.ResourceClasses.GatewayClass);
  const clusterStates = Object.fromEntries(
    clusters.map(c => [c, listCoverage(query, request, [c], limitFor).state])
  );
  const { classesFor, loadingFor, loading } = classesForClusters(
    query.items as GatewayClassLike[] | null,
    clusterStates,
    list.state
  );
  const split = splitWaypoints(gateways, classesFor);
  return {
    waypoints: split.waypoints,
    undecided: undecidedShown(split.undecided, loadingFor),
    classesFor,
    loadingFor,
    loading,
  };
}
