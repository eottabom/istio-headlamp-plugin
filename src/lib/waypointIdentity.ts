/**
 * Whether an L4 AuthorizationPolicy that matches on the client's identity is
 * enforced behind a waypoint, where ztunnel at the destination "will see
 * traffic with the waypoint's identity, not the source identity"
 * (https://istio.io/latest/docs/ambient/usage/l4-policy/).
 *
 * Kept free of Headlamp and React imports so it can be tested without a browser.
 */

import { InjectorState } from './injectionParse';
import {
  DRY_RUN_ANNOTATION,
  isDryRun,
  L7Subject,
  WaypointClass,
  waypointClassOf,
  WaypointGateway,
  waypointUse,
} from './l7decision';
import { istioInfraRole, podMeshState, resolveWaypoint } from './mesh';
import { podFinished } from './podPhase';

const SOURCE_KEYS = ['principals', 'namespaces', 'serviceAccounts'] as const;
// The other source conditions need L7, so such a policy is not judged here.
const CONDITION_KEYS = ['source.principal', 'source.namespace'];

interface IdentityMatch {
  path: string;
  kind: 'principals' | 'namespaces' | 'serviceAccounts';
  negated: boolean;
  values: string[];
}

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];

/** Every field of the rules that matches on who the peer is. */
export function identityMatches(rules: unknown): IdentityMatch[] {
  const found: IdentityMatch[] = [];
  const add = (path: string, kind: IdentityMatch['kind'], negated: boolean, value: unknown) => {
    const values = strings(value);
    if (values.length > 0) found.push({ path, kind, negated, values });
  };
  (Array.isArray(rules) ? rules : []).forEach((rule: any, i) => {
    (Array.isArray(rule?.from) ? rule.from : []).forEach((from: any, j: number) => {
      for (const kind of SOURCE_KEYS) {
        const not = `not${kind[0].toUpperCase()}${kind.slice(1)}`;
        add(`rules[${i}].from[${j}].source.${kind}`, kind, false, from?.source?.[kind]);
        add(`rules[${i}].from[${j}].source.${not}`, kind, true, from?.source?.[not]);
      }
    });
    (Array.isArray(rule?.when) ? rule.when : []).forEach((when: any, j: number) => {
      if (!CONDITION_KEYS.includes(when?.key)) return;
      const kind = `${when.key.slice('source.'.length)}s` as IdentityMatch['kind'];
      add(`rules[${i}].when[${j}] (${when.key})`, kind, false, when.values);
      add(`rules[${i}].when[${j}] (${when.key})`, kind, true, when.notValues);
    });
  });
  return found;
}

/** The waypoint proxy's identity. */
export interface WaypointIdentity {
  namespace: string;
  name: string;
  serviceAccount: string;
}

type GatewayClasses = Array<{
  metadata: { name: string } & WaypointClass;
  jsonData?: { spec?: { controllerName?: string } };
}> | null;

/**
 * The service account istiod runs a waypoint as: the annotation, else the
 * Gateway's name. Only classes of `istio.io/gateway-controller` suffix it with
 * the class (`DisableNameSuffix` in
 * pilot/pkg/config/kube/gatewaycommon/classinfo.go), not the waypoint ones.
 */
export function waypointServiceAccount(
  gateway: WaypointGateway,
  gatewayClasses?: GatewayClasses
): string {
  const name = gateway.metadata.name ?? '';
  const className = gateway.jsonData?.spec?.gatewayClassName;
  const controller = gatewayClasses?.find(c => c.metadata.name === className)?.jsonData?.spec
    ?.controllerName;
  const suffixed = className === 'istio' || controller === 'istio.io/gateway-controller';
  return (
    gateway.metadata.annotations?.['gateway.istio.io/service-account'] ||
    (suffixed ? `${name}-${className}` : name)
  );
}

/** Whether something matches the waypoint: certainly, not, or depending on more than identity. */
type Match = 'yes' | 'no' | 'maybe';

const all = (parts: Match[]): Match =>
  parts.includes('no') ? 'no' : parts.includes('maybe') ? 'maybe' : 'yes';
const any = (parts: Match[]): Match =>
  parts.includes('yes') ? 'yes' : parts.includes('maybe') ? 'maybe' : 'no';

/**
 * Whether one value of an identity field matches the waypoint. Its trust domain
 * is taken to be the one a principal names: it is the mesh's.
 */
function valueMatches(
  kind: IdentityMatch['kind'],
  value: string,
  waypoint: WaypointIdentity,
  policyNamespace: string
): boolean {
  if (value === '*') return true;
  const { namespace, serviceAccount } = waypoint;
  if (kind === 'serviceAccounts') {
    // A name with no namespace is one in the policy's own.
    const full = value.includes('/') ? value : `${policyNamespace}/${value}`;
    return full === `${namespace}/${serviceAccount}`;
  }
  const id = kind === 'principals' ? `/ns/${namespace}/sa/${serviceAccount}` : namespace;
  if (value.endsWith('*')) {
    const prefix = value.slice(0, -1);
    if (kind === 'namespaces') return id.startsWith(prefix);
    const at = prefix.indexOf('/ns/');
    return at < 0 || id.startsWith(prefix.slice(at));
  }
  if (value.startsWith('*')) {
    const suffix = value.slice(1);
    return id.endsWith(suffix) || (kind === 'principals' && suffix.endsWith(id));
  }
  return kind === 'principals' ? value.endsWith(id) : value === id;
}

/** Whether a value picks out the waypoint's own identity, or any identity at all. */
function namesWaypoint(
  kind: IdentityMatch['kind'],
  value: string,
  waypoint: WaypointIdentity,
  policyNamespace: string
): boolean {
  if (value === '*') return true;
  if (!valueMatches(kind, value, waypoint, policyNamespace)) return false;
  if (kind === 'serviceAccounts') return true;
  if (kind === 'namespaces') return false;
  return (
    value.endsWith(`/sa/${waypoint.serviceAccount}`) ||
    (value.endsWith('*') && !value.includes('/ns/'))
  );
}

/** What one rule makes of a request carrying the waypoint's identity. */
function ruleMatches(rule: any, waypoint: WaypointIdentity, policyNamespace: string): Match {
  const field = (kind: IdentityMatch['kind'], values: unknown, negated: boolean): Match => {
    const list = strings(values);
    if (list.length === 0) return 'yes';
    const hit = list.some(v => valueMatches(kind, v, waypoint, policyNamespace));
    return hit !== negated ? 'yes' : 'no';
  };
  const sources: Match[] = (Array.isArray(rule?.from) ? rule.from : []).map((from: any) => {
    const source = from?.source ?? {};
    const parts: Match[] = [];
    const read = new Set<string>();
    for (const kind of SOURCE_KEYS) {
      const not = `not${kind[0].toUpperCase()}${kind.slice(1)}`;
      parts.push(field(kind, source[kind], false), field(kind, source[not], true));
      read.add(kind).add(not);
    }
    if (Object.keys(source).some(key => !read.has(key))) parts.push('maybe');
    return all(parts);
  });
  const conditions: Match[] = (Array.isArray(rule?.when) ? rule.when : []).map((when: any) => {
    if (!CONDITION_KEYS.includes(when?.key)) return 'maybe';
    const kind = `${when.key.slice('source.'.length)}s` as IdentityMatch['kind'];
    return all([field(kind, when.values, false), field(kind, when.notValues, true)]);
  });
  return all([
    sources.length > 0 ? any(sources) : 'yes',
    ...conditions,
    Array.isArray(rule?.to) && rule.to.length > 0 ? 'maybe' : 'yes',
  ]);
}

/**
 * Whether the rules were written with this waypoint's identity in view, so
 * there is nothing to say. An ALLOW lets it in by name, either without further
 * conditions or in every rule that asks who the peer is. A DENY names it in
 * every such field, excepted or on purpose.
 */
function accountsFor(
  rules: any[],
  action: string,
  waypoint: WaypointIdentity,
  policyNamespace: string
): boolean {
  const names = (m: IdentityMatch, value: string) =>
    namesWaypoint(m.kind, value, waypoint, policyNamespace);
  if (action !== 'ALLOW') {
    return identityMatches(rules).every(m =>
      m.negated ? m.values.some(v => names(m, v)) : m.values.every(v => names(m, v))
    );
  }
  const asking = rules
    .filter(rule => identityMatches([rule]).length > 0)
    .map(rule => ({
      result: ruleMatches(rule, waypoint, policyNamespace),
      named: identityMatches([rule]).some(m => !m.negated && m.values.some(v => names(m, v))),
    }));
  const letIn = (r: (typeof asking)[number]) => r.named && r.result !== 'no';
  return asking.some(r => letIn(r) && r.result === 'yes') || asking.every(letIn);
}

/** The identity fields of a policy ztunnel would judge on them alone, else none. */
export function ztunnelIdentityMatches(policy: L7Subject): IdentityMatch[] {
  const action = policy.spec?.action ?? 'ALLOW';
  const applies =
    policy.attachmentKind !== 'targetRef' &&
    !isDryRun(policy.metadata.annotations?.[DRY_RUN_ANNOTATION]) &&
    policy.l7Requirements.length === 0 &&
    (action === 'ALLOW' || action === 'DENY');
  return applies ? identityMatches(policy.spec?.rules) : [];
}

export interface WaypointIdentityInputs {
  /** The Pods of the namespaces the policy reaches; null when not read. */
  pods: Array<{ metadata: { namespace?: string; labels?: Record<string, string> } }> | null;
  services: Array<{
    metadata: { name: string; namespace?: string; labels?: Record<string, string> };
    jsonData?: { spec?: { selector?: Record<string, string> } };
  }> | null;
  namespaces: Array<{ metadata: { name: string; labels?: Record<string, string> } }> | null;
  /** Gateways confirmed as waypoints. */
  waypoints: WaypointGateway[];
  /** Gateways that may be waypoints (`splitBindings`). */
  undecided?: WaypointGateway[];
  gatewayClasses?: GatewayClasses;
  injectors?: InjectorState | null;
}

export interface BehindWaypoint {
  /** The fields that see a waypoint's identity instead of the client's. */
  fields: string[];
  /** The waypoints whose identity the rules do not name. */
  waypoints: WaypointIdentity[];
  /**
   * What the policy makes of requests through them, whoever the client is:
   * its rules match all of them, none, or go by something else.
   */
  effect: Match;
  /** A Service names a waypoint whose use could not be confirmed. */
  unconfirmed: boolean;
}

/**
 * The waypoints that stand in front of a Service of a Pod the policy selects in
 * ambient mode. Waypoints for workload traffic are not looked at.
 */
export function behindWaypoint(
  policy: L7Subject,
  {
    pods,
    services,
    namespaces,
    waypoints,
    undecided = [],
    gatewayClasses,
    injectors,
  }: WaypointIdentityInputs
): BehindWaypoint {
  const matches = ztunnelIdentityMatches(policy);
  const none: BehindWaypoint = {
    fields: [],
    waypoints: [],
    effect: 'no',
    unconfirmed: false,
  };
  if (matches.length === 0) return none;
  const labels = Object.entries(policy.selectorLabels ?? {});
  const found = new Map<string, WaypointIdentity>();
  let unconfirmed = false;
  for (const pod of pods ?? []) {
    const namespace = namespaces?.find(n => n.metadata.name === pod.metadata.namespace);
    if (
      podFinished(pod as any) ||
      istioInfraRole(pod as any) ||
      !labels.every(([key, value]) => pod.metadata.labels?.[key] === value) ||
      podMeshState(pod as any, namespace as any, injectors).mode !== 'ambient'
    ) {
      continue;
    }
    for (const service of services ?? []) {
      const selector = Object.entries(service.jsonData?.spec?.selector ?? {});
      if (
        service.metadata.namespace !== pod.metadata.namespace ||
        selector.length === 0 ||
        !selector.every(([key, value]) => pod.metadata.labels?.[key] === value)
      ) {
        continue;
      }
      const binding = resolveWaypoint(service as any, namespace as any);
      if (!binding.name || binding.disabled) continue;
      const waypointNamespace = binding.namespace ?? pod.metadata.namespace!;
      const bound = (w: WaypointGateway) =>
        w.metadata.name === binding.name && w.metadata.namespace === waypointNamespace;
      const confirmed = waypoints.find(bound);
      const gateway = confirmed ?? undecided.find(bound);
      if (!gateway) continue;
      const use = waypointUse(
        gateway,
        pod.metadata.namespace!,
        namespace?.metadata.labels ?? null,
        waypointClassOf(gateway, gatewayClasses),
        { is: confirmed ? true : undefined }
      );
      if (use.state === 'unconfirmed') unconfirmed = true;
      if (use.state !== 'serves') continue;
      found.set(`${waypointNamespace}/${binding.name}`, {
        namespace: waypointNamespace,
        name: binding.name,
        serviceAccount: waypointServiceAccount(gateway, gatewayClasses),
      });
    }
  }
  const action = policy.spec?.action ?? 'ALLOW';
  const rules = (policy.spec?.rules ?? []) as any[];
  const namespace = policy.metadata.namespace ?? '';
  const unnamed = [...found.values()].filter(w => !accountsFor(rules, action, w, namespace));
  if (unnamed.length === 0) return { ...none, unconfirmed };
  const effects = unnamed.map(w => any(rules.map(rule => ruleMatches(rule, w, namespace))));
  return {
    fields: matches.map(m => m.path),
    waypoints: unnamed,
    effect: effects.every(e => e === effects[0]) ? effects[0] : 'maybe',
    unconfirmed,
  };
}

export type WaypointIdentityCheck =
  | { state: 'none' }
  | { state: 'checking' }
  /** The rules see these waypoints, not the client. */
  | ({ state: 'behind' } & Omit<BehindWaypoint, 'unconfirmed'>)
  /** What would say whether a waypoint is in the path could not be read. */
  | { state: 'unchecked'; fields: string[] };

/** How each list the search reads ended up, as far as finding none depends on it. */
export interface IdentityReads {
  gatewaysComplete: boolean;
  /** No waypoint can be in the path, so nothing else was read. */
  noGateway: boolean;
  /** The Pods, Services and GatewayClasses all answered in full. */
  listsComplete: boolean;
  namespacesComplete: boolean;
  /** The policy's own Namespace was read, which answers for one reaching only it. */
  ownNamespaceRead: boolean;
  meshWide: boolean;
  /** The policy's namespace may be the mesh root, so it may reach the others. */
  maybeRoot: boolean;
}

/**
 * Whether finding no waypoint could be for want of reading. Whether ztunnel's
 * DaemonSet was read does not come into it: a Pod's own mark says it is ambient.
 */
export function identityUnread(read: IdentityReads): boolean {
  if (!read.gatewaysComplete) return true;
  if (read.noGateway) return false;
  return (
    read.maybeRoot ||
    !read.listsComplete ||
    (!read.namespacesComplete && (read.meshWide || !read.ownNamespaceRead))
  );
}

/**
 * The verdict from what was found and how much of the cluster was read: a
 * waypoint found stands, and finding none counts only from a full read.
 */
export function identityVerdict(
  policy: L7Subject,
  found: BehindWaypoint,
  read: { loading: boolean; unread: boolean }
): WaypointIdentityCheck {
  const matches = ztunnelIdentityMatches(policy);
  if (matches.length === 0) return { state: 'none' };
  if (read.loading) return { state: 'checking' };
  if (found.waypoints.length > 0) {
    const { fields, waypoints, effect } = found;
    return { state: 'behind', fields, waypoints, effect };
  }
  return read.unread || found.unconfirmed
    ? { state: 'unchecked', fields: matches.map(m => m.path) }
    : { state: 'none' };
}
