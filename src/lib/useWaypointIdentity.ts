import { K8s } from '@kinvolk/headlamp-plugin/lib';
import { useMeshStatus } from './detect';
import { useSidecarInjectors } from './injection';
import { L7Subject } from './l7decision';
import { NO_OBJECT } from './labels';
import { useMeshConfig } from './meshConfig';
import { labelSelector } from './policyScope';
import { useCoveredList } from './useReadScope';
import { splitBindings } from './waypointClass';
import {
  behindWaypoint,
  identityUnread,
  identityVerdict,
  WaypointIdentityCheck,
  ztunnelIdentityMatches,
} from './waypointIdentity';

/** Reads what {@link behindWaypoint} needs; nothing where no waypoint can be in the path. */
export function useWaypointIdentity(policy: L7Subject): WaypointIdentityCheck {
  const applies = ztunnelIdentityMatches(policy).length > 0;
  const {
    ambientEnabled,
    ztunnelUnknown,
    gateways,
    gatewayListState,
    loading: meshLoading,
  } = useMeshStatus(policy.cluster);
  const {
    rootNamespace,
    rootVerified,
    rootCandidates,
    loading: meshConfigLoading,
  } = useMeshConfig(policy.cluster);
  const inCluster = policy.cluster ? { cluster: policy.cluster } : {};
  const policyNs = policy.metadata.namespace ?? '';
  // A policy in the confirmed root reaches every namespace; in one that may be
  // the root, finding no waypoint in its own says nothing about the others.
  const meshWide = rootVerified && policyNs === rootNamespace;
  const maybeRoot =
    !rootVerified &&
    (rootCandidates ? rootCandidates.includes(policyNs) : policyNs === rootNamespace);
  // With no Gateway at all there is no waypoint, so nothing else is read.
  const noGateway = gatewayListState === 'complete' && gateways.length === 0;
  const concerns = applies && (ambientEnabled || ztunnelUnknown) && !noGateway;
  const narrow = concerns ? {} : { fieldSelector: NO_OBJECT };
  const scope = { ...inCluster, ...(meshWide ? {} : { namespace: policyNs }), ...narrow };
  const selector = labelSelector(policy.selectorLabels);
  const pods = useCoveredList(K8s.ResourceClasses.Pod, {
    ...scope,
    ...(selector ? { labelSelector: selector } : {}),
  });
  const services = useCoveredList(K8s.ResourceClasses.Service, scope);
  const namespaces = useCoveredList(K8s.ResourceClasses.Namespace, { ...inCluster, ...narrow });
  // An account limited to its namespaces cannot list them, but may read this one.
  const [ownNamespace, ownNamespaceError] = K8s.ResourceClasses.Namespace.useGet(
    policyNs,
    undefined,
    inCluster
  );
  const classes = useCoveredList(K8s.ResourceClasses.GatewayClass, { ...inCluster, ...narrow });
  const injectors = useSidecarInjectors(policy.cluster);

  const lists = [pods, services, classes];
  const namespacesRead = namespaces.list.state === 'complete';
  const loading =
    meshLoading ||
    gatewayListState === 'loading' ||
    meshConfigLoading ||
    injectors.loading ||
    (concerns &&
      ([...lists, namespaces].some(({ list }) => list.state === 'loading') ||
        (!namespacesRead && !ownNamespace && !ownNamespaceError)));
  const gatewayClasses = classes.list.state === 'complete' ? (classes.query.items as any) : null;
  const { waypoints, undecided } = splitBindings(gateways, gatewayClasses);
  const found = behindWaypoint(policy, {
    pods: pods.query.items as any,
    services: services.query.items as any,
    namespaces: (namespacesRead
      ? namespaces.query.items
      : ownNamespace
      ? [ownNamespace]
      : null) as any,
    waypoints: waypoints as any,
    undecided: undecided as any,
    gatewayClasses,
    injectors,
  });
  // Without ambient there is no ztunnel to see anything.
  if (!ambientEnabled && !ztunnelUnknown && !meshLoading) return { state: 'none' };
  const unread = identityUnread({
    gatewaysComplete: gatewayListState === 'complete',
    noGateway,
    listsComplete: lists.every(({ list }) => list.state === 'complete'),
    namespacesComplete: namespacesRead,
    ownNamespaceRead: Boolean(ownNamespace),
    meshWide: Boolean(meshWide),
    maybeRoot: Boolean(maybeRoot),
  });
  return identityVerdict(policy, found, { loading, unread });
}
