import { K8s } from '@kinvolk/headlamp-plugin/lib';
import { KubeObject } from '@kinvolk/headlamp-plugin/lib/k8s/cluster';
import { useMemo } from 'react';
import {
  BackendList,
  backendListOf,
  failedClusters,
  injectorServiceNamespaces,
  InjectorState,
  injectorsWithBackends,
  namespaceInjectors,
  UnavailableIstiod,
  unavailableIstiodPods,
  withIstiodPodReasons,
} from './injectionParse';
import { ISTIO_SYSTEM_NAMESPACE, NO_OBJECT } from './labels';
import { hiddenScopes, ListCoverage } from './readScope';
import { useCoveredList, useReadScope } from './useReadScope';

/** Not in Headlamp's ResourceClasses, so declared here like ControlPlaneRevision. */
class MutatingWebhookConfiguration extends KubeObject<any> {
  static kind = 'MutatingWebhookConfiguration';
  static apiName = 'mutatingwebhookconfigurations';
  static apiVersion = 'admissionregistration.k8s.io/v1';
  static isNamespaced = false;
}

/**
 * The Istio webhooks that inject sidecars by namespace. Listing them is
 * cluster-scoped and often not permitted; the clusters whose list failed are
 * recorded so `injectionCheck` reports them as unverified rather than as
 * having no injector.
 *
 * The Services the webhooks call, and the Deployments and EndpointSlices in
 * their namespaces, tell whether a running istiod is behind each one
 * (`injectorsWithBackends`). Each injector is judged from its own cluster
 * and namespace: until those lists answer there, or where they failed, the
 * verdict is the selectors' alone. Where an istiod runs but is not
 * available, the Pods in its namespace say why (`withIstiodPodReasons`);
 * they are listed only then.
 *
 * With `cluster`, only that cluster's webhooks and backends, so a failure
 * elsewhere cannot leave its namespaces unverified. With `podReasons`, for
 * a page that shows why an istiod is down, its Pods are read for that;
 * without, as in every row of a table, the Deployment's reason stands.
 */
export function useSidecarInjectors(
  cluster?: string,
  { podReasons = false }: { podReasons?: boolean } = {}
): InjectorState {
  const { query } = useCoveredList(MutatingWebhookConfiguration, { cluster });
  const { items, error, errors } = query;
  // While Headlamp probes the API the list is null with no error yet.
  const loading = items === null && !error;
  const injectors = useMemo(() => namespaceInjectors(items), [items]);
  // Keyed by value: the list is rebuilt whenever the webhooks refresh.
  const namespacesKey = injectorServiceNamespaces(injectors).join(',');
  const namespaces = useMemo(
    () => (namespacesKey ? namespacesKey.split(',') : []),
    [namespacesKey]
  );
  // Hooks cannot be skipped. With no Service to look up (no webhook yet, or
  // the list was refused), the lists ask for nothing: an empty namespace list
  // would list every namespace. A single namespace as a string shares the
  // cached list other hooks read.
  const backendQuery =
    namespaces.length === 0
      ? { namespace: ISTIO_SYSTEM_NAMESPACE, fieldSelector: NO_OBJECT, cluster }
      : { namespace: namespaces.length === 1 ? namespaces[0] : namespaces, cluster };
  // A backend in a namespace the settings leave out was not read, which
  // leaves its injector unconfirmed rather than "no Service".
  const { clusters, limitFor } = useReadScope();
  const hiddenKey = JSON.stringify(
    hiddenScopes(namespaces, cluster ? [cluster] : clusters, limitFor)
  );
  const services = useBackendList(
    useCoveredList(K8s.ResourceClasses.Service, backendQuery),
    hiddenKey
  );
  const deployments = useBackendList(
    useCoveredList(K8s.ResourceClasses.Deployment, backendQuery),
    hiddenKey
  );
  const endpointSlices = useBackendList(
    useCoveredList(K8s.ResourceClasses.EndpointSlice, backendQuery),
    hiddenKey
  );
  const judged = useMemo(
    () => injectorsWithBackends(injectors, services, deployments, endpointSlices),
    [injectors, services, deployments, endpointSlices]
  );
  // Only an istiod that runs with no ready Pod needs its Pods read, and
  // only those its Deployment's selector can pick; the list asks for
  // nothing otherwise.
  const podScope = podReasons
    ? unavailableIstiodPods(judged, deployments)
    : { namespaces: [] as string[], labelSelector: undefined };
  const podNamespacesKey = podScope.namespaces.join(',');
  const podNamespaces = useMemo(
    () => (podNamespacesKey ? podNamespacesKey.split(',') : []),
    [podNamespacesKey]
  );
  const podQuery =
    podNamespaces.length === 0
      ? { namespace: ISTIO_SYSTEM_NAMESPACE, fieldSelector: NO_OBJECT, cluster }
      : {
          namespace: podNamespaces.length === 1 ? podNamespaces[0] : podNamespaces,
          ...(podScope.labelSelector ? { labelSelector: podScope.labelSelector } : {}),
          cluster,
        };
  const podHiddenKey = JSON.stringify(
    hiddenScopes(podNamespaces, cluster ? [cluster] : clusters, limitFor)
  );
  const pods = useBackendList(useCoveredList(K8s.ResourceClasses.Pod, podQuery), podHiddenKey);
  // Keyed by value: every event of a Pod in that namespace rebuilds the list,
  // and the state should change only when a reason does.
  const reasonsKey = podReasons
    ? JSON.stringify(
        withIstiodPodReasons(judged, deployments, pods).map(
          injector => injector.unavailableIstiods ?? null
        )
      )
    : '';
  return useMemo(() => {
    const failed = failedClusters([error, ...(errors ?? [])]);
    const reasons = (reasonsKey ? JSON.parse(reasonsKey) : []) as (UnavailableIstiod[] | null)[];
    return {
      loading,
      injectors: judged.map((injector, i) =>
        reasons[i] ? { ...injector, unavailableIstiods: reasons[i]! } : injector
      ),
      unreadableClusters: failed.clusters,
      unreadable: failed.unattributed,
    };
  }, [loading, judged, error, errors, reasonsKey]);
}

/** `backendListOf`, kept while its inputs stay the same by value. */
function useBackendList(
  covered: { query: Parameters<typeof backendListOf>[0]; list: ListCoverage },
  /** The scopes the settings leave out (`hiddenScopes`), as JSON so the memo keys by value. */
  hiddenKey: string
): BackendList {
  const { query, list } = covered;
  const { items, error, errors, clusterResults } = query;
  const pending = list.state === 'loading';
  // Keyed by value: clusterResults and the unsent clusters are rebuilt every render.
  const answeredKey = clusterResults
    ? [...Object.keys(clusterResults), ...list.notRequested].sort().join(',')
    : undefined;
  return useMemo(
    () => backendListOf(query, list, JSON.parse(hiddenKey)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [pending, items, error, errors, answeredKey, hiddenKey]
  );
}
