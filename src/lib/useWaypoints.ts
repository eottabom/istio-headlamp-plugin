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
 * cheap for every other page. Each Gateway is judged by its own cluster's
 * classes: one cluster refusing them leaves the others' waypoints decided.
 * Recomputed each render: a few Gateways, and nothing memoised on stale state.
 */
export function useWaypoints(gateways: any[]) {
  const { query, list } = useCoveredList(K8s.ResourceClasses.GatewayClass);
  const { clusters, limitFor } = useReadScope();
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
