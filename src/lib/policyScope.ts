/**
 * How far a policy reaches, decided from its kind, its namespace and the mesh
 * root namespace.
 *
 * Kept free of Headlamp and React imports so the rules can be tested without a
 * cluster or a browser; Badges.tsx and SecurityDetail.tsx render the result.
 */

/** The mesh root namespace as far as it is known. */
export type MeshRoot =
  | { state: 'loading' }
  /**
   * Not readable, or the mesh configs disagree. `candidates`, when set, are
   * every root an istiod may take, so no other namespace is one.
   */
  | { state: 'unknown'; candidates?: string[] }
  | { state: 'known'; namespace: string };

/**
 * One reading of the mesh config for every view. `rootVerified` already counts
 * a control-plane namespace with no mesh config as known: istiod then uses its
 * own namespace as the root.
 */
export function meshRoot(config: {
  loading: boolean;
  rootVerified: boolean;
  rootNamespace: string;
  rootCandidates?: string[];
}): MeshRoot {
  if (config.rootVerified) return { state: 'known', namespace: config.rootNamespace };
  if (config.loading) return { state: 'loading' };
  return config.rootCandidates
    ? { state: 'unknown', candidates: config.rootCandidates }
    : { state: 'unknown' };
}

/** Whether `namespace` may be the mesh root: it is, or the root is not known to be another. */
export function mayBeRoot(root: MeshRoot, namespace: string | undefined): boolean {
  if (root.state === 'known') return root.namespace === namespace;
  if (root.state === 'unknown' && root.candidates) {
    return namespace !== undefined && root.candidates.includes(namespace);
  }
  return true;
}

/** Whether some istiod takes `namespace` as its root while others take another. */
export function someTakeAsRoot(root: MeshRoot, namespace: string | undefined): boolean {
  return (
    root.state === 'unknown' && namespace !== undefined && !!root.candidates?.includes(namespace)
  );
}

/** The note under a scope the mesh root leaves open (`rootUnconfirmed`). */
export function rootUnconfirmedNote(root: MeshRoot, namespace: string | undefined): string {
  return someTakeAsRoot(root, namespace)
    ? 'Scope differs by istiod: some take this namespace as the mesh root, and others do not.'
    : 'Scope unconfirmed: the mesh root namespace could not be confirmed, and this namespace may be it.';
}

interface RootRule {
  /** A policy with no selector in the root namespace. */
  selectorless: 'mesh' | 'sidecar-default';
  /** A policy with a selector in the root namespace. */
  selector: 'mesh' | 'root-namespace' | 'ignored' | 'version-dependent';
}

/**
 * What the root namespace does to each kind. Measured on Istio 1.30.1 with a
 * policy in istio-system selecting a sidecar Pod in another namespace, and a
 * control copy in that Pod's own namespace that did apply:
 *  - AuthorizationPolicy, RequestAuthentication and EnvoyFilter reached it;
 *  - PeerAuthentication, Telemetry and Sidecar did not.
 * istiod drops a PeerAuthentication selector in the root altogether, and
 * applies Telemetry and Sidecar selectors to the root namespace's own
 * workloads. WasmPlugin and TrafficExtension follow their references ("applied
 * to all applicable workloads in any namespace"). A ProxyConfig selector in the
 * root reaches other namespaces only from Istio 1.32.
 */
const ROOT_RULES: Record<string, RootRule> = {
  AuthorizationPolicy: { selectorless: 'mesh', selector: 'mesh' },
  RequestAuthentication: { selectorless: 'mesh', selector: 'mesh' },
  EnvoyFilter: { selectorless: 'mesh', selector: 'mesh' },
  WasmPlugin: { selectorless: 'mesh', selector: 'mesh' },
  TrafficExtension: { selectorless: 'mesh', selector: 'mesh' },
  PeerAuthentication: { selectorless: 'mesh', selector: 'ignored' },
  Telemetry: { selectorless: 'mesh', selector: 'root-namespace' },
  Sidecar: { selectorless: 'sidecar-default', selector: 'root-namespace' },
  ProxyConfig: { selectorless: 'mesh', selector: 'version-dependent' },
};

type Labels = Record<string, string> | undefined;

export type AppliesToScope =
  | { type: 'targetRef' }
  /** The mesh root namespace is still being read. */
  | { type: 'pending' }
  | { type: 'namespace'; namespace: string; rootUnconfirmed: boolean }
  | { type: 'selector'; namespace: string; labels: Labels; rootUnconfirmed: boolean }
  | { type: 'mesh' }
  /** A selectorless Sidecar in the root: the default for namespaces without one. */
  | { type: 'sidecar-default' }
  | { type: 'mesh-selector'; labels: Labels }
  | { type: 'ignored'; labels: Labels }
  | { type: 'version-dependent'; labels: Labels };

/**
 * Where a resource applies. Kinds the root namespace does not change keep their
 * namespace scope; for the others the root has to be known, and while it is
 * not, the namespace scope is shown as unconfirmed rather than as a fact.
 */
export function appliesToScope(input: {
  kind: string | undefined;
  namespace: string;
  attachment: 'targetRef' | 'selector' | 'namespace';
  labels: Labels;
  root: MeshRoot;
}): AppliesToScope {
  const { kind, namespace, attachment, labels, root } = input;
  if (attachment === 'targetRef') return { type: 'targetRef' };
  const rule = kind ? ROOT_RULES[kind] : undefined;
  if (rule && root.state === 'loading') return { type: 'pending' };
  // Outside every root an istiod may take, the namespace scope is a fact.
  const rootUnconfirmed = Boolean(rule) && root.state === 'unknown' && mayBeRoot(root, namespace);
  const inRoot = Boolean(rule) && root.state === 'known' && root.namespace === namespace;

  if (attachment === 'selector') {
    if (!inRoot) return { type: 'selector', namespace, labels, rootUnconfirmed };
    switch (rule!.selector) {
      case 'mesh':
        return { type: 'mesh-selector', labels };
      case 'ignored':
        return { type: 'ignored', labels };
      case 'version-dependent':
        return { type: 'version-dependent', labels };
      case 'root-namespace':
        return { type: 'selector', namespace, labels, rootUnconfirmed: false };
    }
  }
  if (!inRoot) return { type: 'namespace', namespace, rootUnconfirmed };
  return rule!.selectorless === 'sidecar-default' ? { type: 'sidecar-default' } : { type: 'mesh' };
}

/** A label no Pod carries, for a query that has to run but is not needed. */
export const NO_POD_SELECTOR = 'istio-headlamp-plugin.invalid/unused';

/** `matchLabels` as a Kubernetes label selector string. */
export function labelSelector(labels: Record<string, string> | undefined): string {
  return Object.entries(labels ?? {})
    .map(([key, value]) => `${key}=${value}`)
    .join(',');
}
