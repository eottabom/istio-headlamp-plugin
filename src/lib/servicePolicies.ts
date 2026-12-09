/**
 * Which AuthorizationPolicies apply to traffic addressed to a Service.
 *
 * Four attachments reach it, and a list that shows only the first understates
 * what is in force:
 *
 *  - a targetRef naming the Service itself;
 *  - a targetRef naming the waypoint Gateway the Service is enrolled with,
 *    which applies to everything that waypoint handles, this Service included;
 *  - a root-namespace targetRef naming the waypoint's GatewayClass;
 *  - a policy with neither selector nor targetRef, in the Service's namespace
 *    or in the mesh root namespace, which applies mesh-wide.
 *
 * Selector-based policies match pods, not Services, so they are left to the
 * Pod page.
 */
import { waypointRefMatch } from './waypointPolicies';

export interface PolicyLike {
  metadata: { namespace?: string };
  targetRefs: Array<{ group?: string; kind?: string; name?: string; namespace?: string }>;
  attachmentKind: 'targetRef' | 'selector' | 'namespace';
}

export interface ServiceTarget {
  name: string;
  namespace: string;
  rootNamespace: string;
  /** The waypoint the Service is enrolled with, when it has a live binding. */
  waypoint?: { name: string; namespace: string };
}

export function policiesForService<P extends PolicyLike>(policies: P[], svc: ServiceTarget): P[] {
  return policies.filter(p => {
    const policyNs = p.metadata.namespace;
    if (p.attachmentKind === 'namespace') {
      return policyNs === svc.namespace || policyNs === svc.rootNamespace;
    }
    if (p.attachmentKind !== 'targetRef') return false;
    return p.targetRefs.some(r => {
      const kind = r.kind ?? 'Service';
      // istiod matches a Service ref from the Service's own namespace and does not
      // read the ref's namespace, which the CRD keeps empty.
      if (kind === 'Service') return r.name === svc.name && policyNs === svc.namespace;
      if (!svc.waypoint) return false;
      const match = waypointRefMatch(r, policyNs, svc.waypoint);
      return match === 'gateway' || (match === 'gateway-class' && policyNs === svc.rootNamespace);
    });
  });
}

// Judged with the AuthorizationPolicy page's verdict, so both say the same.
export { waypointUse } from './l7decision';
export type { WaypointGateway, WaypointUse } from './l7decision';
