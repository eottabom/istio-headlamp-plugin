/**
 * Which Gateways are waypoints. Kept free of Headlamp and React imports so it
 * can be tested without a cluster; every screen that lists or binds waypoints
 * reads this one verdict.
 *
 * istiod deploys a Gateway with its waypoint template when the Gateway's
 * GatewayClass names the `istio.io/mesh-controller` controller, whatever the
 * class is called; with no such GatewayClass object it falls back to its
 * built-in classes, where `istio-waypoint` is that controller's
 * (pilot/pkg/config/kube/gatewaycommon/deploymentcontroller.go Reconcile,
 * classinfo.go GetBuiltinGatewayClasses).
 *
 * The class decides only what istiod deploys. Its ambient index still takes
 * every Gateway with an address as a target for `istio.io/use-waypoint`
 * (ambient/waypoints.go gatewayToWaypointTransform), so a Service may be sent
 * to a Gateway that runs no waypoint proxy.
 */
import type { ListState } from './access';
import { WaypointClass, waypointClassOf, waypointHandles } from './l7decision';
import { EASTWEST_CONTROLLER, WAYPOINT_CONTROLLER, WAYPOINT_GATEWAY_CLASS } from './labels';

export interface GatewayClassLike {
  cluster?: string;
  metadata: { name: string; labels?: Record<string, string>; annotations?: Record<string, string> };
  jsonData?: { spec?: { controllerName?: string } };
}

export interface GatewayLike {
  cluster?: string;
  metadata: { name?: string; namespace?: string; labels?: Record<string, string> };
  jsonData?: { spec?: { gatewayClassName?: string } };
}

/** The GatewayClasses read for a Gateway's cluster; null where they were not. */
export type ClassesFor = (gateway: GatewayLike) => GatewayClassLike[] | null;

const EASTWEST_CLASS = 'istio-east-west';

/**
 * The classes istiod maps to a controller when no GatewayClass object of the
 * name exists. Applied only once a complete read shows there is none: istiod
 * creates these objects but leaves them to be changed
 * (gatewaycommon/gatewayclass.go), so a name alone proves nothing. A Map, so
 * that a class named like an Object property is not taken for one of them.
 */
const BUILTIN_WAYPOINT = new Map<string, boolean>([
  [WAYPOINT_GATEWAY_CLASS, true],
  ['istio', false],
  ['istio-remote', false],
  [EASTWEST_CLASS, false],
]);

/**
 * The GatewayClass of `gateway`, from its own cluster: undefined where there is
 * none of that name, null where the classes were not read.
 */
export function gatewayClassOf<C extends GatewayClassLike>(
  gateway: GatewayLike,
  classes: C[] | null | undefined
): C | undefined | null {
  if (!classes) return null;
  const name = gateway.jsonData?.spec?.gatewayClassName;
  return classes.find(
    c =>
      c.metadata.name === name && (!gateway.cluster || !c.cluster || c.cluster === gateway.cluster)
  );
}

/**
 * Whether istiod runs `gateway` as a waypoint, as the Waypoints and Overview
 * pages list them. Undefined where the GatewayClasses were not read.
 */
export function isWaypointGateway(
  gateway: GatewayLike,
  classes: GatewayClassLike[] | null | undefined
): boolean | undefined {
  const found = gatewayClassOf(gateway, classes);
  if (found === null) return undefined;
  if (found === undefined) {
    return BUILTIN_WAYPOINT.get(gateway.jsonData?.spec?.gatewayClassName ?? '') ?? false;
  }
  return found.jsonData?.spec?.controllerName === WAYPOINT_CONTROLLER;
}

/**
 * Whether a Service bound to `gateway` reaches a waypoint, and why not when it
 * does not or is not known. An east-west gateway is deployed from the
 * waypoint template too; whether it enforces a Service's policies is not
 * confirmed, so it is left open rather than called no waypoint.
 */
export function waypointBinding(
  gateway: GatewayLike,
  classes: GatewayClassLike[] | null | undefined
): { is: boolean | undefined; why?: string } {
  const name = gateway.jsonData?.spec?.gatewayClassName ?? '';
  const found = gatewayClassOf(gateway, classes);
  if (found === null) return { is: undefined, why: 'the GatewayClasses could not be read' };
  const eastWest = found
    ? found.jsonData?.spec?.controllerName === EASTWEST_CONTROLLER
    : name === EASTWEST_CLASS;
  if (eastWest) {
    return { is: undefined, why: `its GatewayClass ${name} is Istio's east-west gateway class` };
  }
  if (isWaypointGateway(gateway, classes)) return { is: true };
  if (found) {
    return {
      is: false,
      why: `its GatewayClass ${name} uses ${
        found.jsonData?.spec?.controllerName ?? 'no controller'
      }, not ${WAYPOINT_CONTROLLER}`,
    };
  }
  return {
    is: false,
    why: BUILTIN_WAYPOINT.has(name)
      ? `its GatewayClass ${name} is one of Istio's built-in gateway classes`
      : `its GatewayClass ${name} does not exist`,
  };
}

/**
 * The Gateways a Service may be bound to, by `waypointBinding`, in one
 * cluster: the waypoints, those that may be, and why each other is not one,
 * keyed `namespace/name`.
 */
export function splitBindings<G extends GatewayLike>(
  gateways: G[],
  classes: GatewayClassLike[] | null | undefined
): { waypoints: G[]; undecided: G[]; why: Record<string, string> } {
  const waypoints: G[] = [];
  const undecided: G[] = [];
  const why: Record<string, string> = {};
  gateways.forEach(g => {
    const binding = waypointBinding(g, classes);
    if (binding.is) waypoints.push(g);
    else if (binding.is === undefined) undecided.push(g);
    if (binding.why) why[`${g.metadata.namespace}/${g.metadata.name}`] = binding.why;
  });
  return { waypoints, undecided, why };
}

/** The waypoints among `gateways`, and those whose class could not be read. */
export function splitWaypoints<G extends GatewayLike>(
  gateways: G[],
  classesFor: ClassesFor
): { waypoints: G[]; undecided: G[] } {
  const waypoints: G[] = [];
  const undecided: G[] = [];
  gateways.forEach(g => {
    const verdict = isWaypointGateway(g, classesFor(g));
    if (verdict) waypoints.push(g);
    else if (verdict === undefined) undecided.push(g);
  });
  return { waypoints, undecided };
}

/**
 * The GatewayClasses each Gateway is judged by, from a list over several
 * clusters: only its own cluster's, and only once that cluster answered in
 * full. `loadingFor` tells a Gateway whose cluster has yet to answer from one
 * whose cluster refused, so one cluster's wait hides nothing of another's;
 * `loading` is whether any has yet to answer.
 */
export function classesForClusters(
  items: GatewayClassLike[] | null,
  /** Each selected cluster's own list state. */
  clusterStates: Record<string, ListState>,
  /** The list's state over all of them. */
  overall: ListState
): { classesFor: ClassesFor; loadingFor: (gateway: GatewayLike) => boolean; loading: boolean } {
  const stateOf = (g: GatewayLike) => (g.cluster ? clusterStates[g.cluster] : overall);
  return {
    classesFor: g => (stateOf(g) === 'complete' ? items : null),
    loadingFor: g => stateOf(g) === 'loading',
    loading: overall === 'loading' || Object.values(clusterStates).includes('loading'),
  };
}

/** The Gateways to name as maybe waypoints: none whose classes are on their way. */
export function undecidedShown<G extends GatewayLike>(
  undecided: G[],
  loadingFor: (gateway: GatewayLike) => boolean
): G[] {
  return undecided.filter(g => !loadingFor(g));
}

/**
 * The traffic a waypoint handles, as the Waypoints and Overview tables show it:
 * the Gateway's own `istio.io/waypoint-for`, else its class's, else `service`.
 */
export function waypointHandlesText(
  waypoint: GatewayLike,
  classes: GatewayClassLike[] | null | undefined,
  classesLoading = false
): string {
  const handles = waypointHandles(
    { metadata: { labels: waypoint.metadata.labels } },
    waypointClassOf(waypoint, classes)
  );
  if (handles !== undefined) return handles;
  return classesLoading ? 'checking…' : 'unknown (GatewayClasses not readable)';
}

/** `namespace/name`, after the cluster when several are selected. */
export function gatewayLabel(gateway: GatewayLike, multiCluster: boolean): string {
  return `${multiCluster && gateway.cluster ? `${gateway.cluster}: ` : ''}${
    gateway.metadata.namespace
  }/${gateway.metadata.name}`;
}

export type { WaypointClass };
