import { K8s } from '@kinvolk/headlamp-plugin/lib';
import { useMemo } from 'react';
import type { ListState } from './access';
import { IstiodWhere, MeshConfigReaders, useControlPlaneNamespace } from './controlPlane';
import {
  MeshDefaultConfig,
  meshRootNamespace,
  meshRootsAgree,
  meshRootVerdict,
  parseMeshConfig,
  pickMeshConfigMap,
  rootUnconfirmedWhy,
} from './meshConfigParse';
import { limitedOnlyBySettings, readFor, requestOf } from './readScope';
import { useCoveredList, useReadScope } from './useReadScope';

export * from './meshConfigParse';

/**
 * The mesh-wide proxy defaults, read from the `istio` ConfigMap.
 *
 * Almost nobody writes ProxyConfig resources: proxy settings overwhelmingly
 * live in `meshConfig.defaultConfig` here, and a ProxyConfig only ever layers
 * an exception on top. A Proxy Configs page that shows the exceptions and not
 * the defaults is empty on most clusters while the real configuration sits one
 * API call away.
 */

export interface MeshConfigResult {
  /** `meshConfig.defaultConfig`, the part that configures proxies. */
  defaultConfig?: MeshDefaultConfig;
  /** The whole parsed mesh config, for anything not covered above. */
  meshConfig?: Record<string, unknown>;
  /** The mesh root namespace, where mesh-wide policies live. */
  rootNamespace: string;
  /** The control-plane namespace the ConfigMap is read from. */
  namespace: string;
  /** Name of the ConfigMap the values came from. */
  sourceName?: string;
  /** The mesh config, or the root (which waits for istiods elsewhere), is still being read. */
  loading: boolean;
  /** Only the mesh config of `namespace` is still being read: all Proxy Configs needs. */
  configLoading: boolean;
  /** Set when the ConfigMap could not be read, usually RBAC. */
  error: unknown;
  /**
   * The root namespace is known rather than guessed: the istiod lookup
   * answered (a 500 is no better than a 403), the control-plane
   * namespace's ConfigMaps were listed, and the mesh configs there (one per
   * revision) all parse and name the same root, as do those of every other
   * namespace the lookup found a running istiod in (`meshRootVerdict`).
   * Otherwise `rootNamespace` is Istio's default, and a mesh config elsewhere
   * would go unseen.
   */
  rootVerified: boolean;
  /** Why the root is not confirmed, for "… not confirmed (<why>)" (`rootUnconfirmedWhy`). */
  rootWhy: string;
  /** Every root the istiods found may take, when that is all that keeps it open. */
  rootCandidates?: string[];
  /** How far `namespace`, and the mesh config read from it, is known (`istiodWhere`). */
  where: IstiodWhere;
  /** The mesh configs the running istiods in `namespace` read (`runningMeshConfigNames`). */
  runningMeshConfigs: string[];
  /** A running istiod in `namespace` merges in a shared mesh config (`sharesMeshConfig`). */
  sharesMeshConfig: boolean;
  /** A managed control plane serves the cluster and no istiod was found. */
  managed: boolean;
  /** Other namespaces a running istiod was found in. */
  elsewhere: string[];
  /** Only the cluster settings kept the mesh config ConfigMaps from being read. */
  configMapsBySettings: boolean;
}

/** With `cluster`, the mesh config of that cluster only. */
export function useMeshConfig(cluster?: string): MeshConfigResult {
  const {
    namespace,
    loading: namespaceLoading,
    where,
    sharesMeshConfig,
    managed,
    stoppedMeshConfigs,
    runningMeshConfigs,
    otherMeshConfigs,
  } = useControlPlaneNamespace(cluster);
  // Keyed by value: the lists are rebuilt whenever the lookup refreshes.
  const stoppedKey = stoppedMeshConfigs.join(',');
  const runningKey = runningMeshConfigs.join(',');
  const { query: configMapQuery, list: configMapList } = useCoveredList(
    K8s.ResourceClasses.ConfigMap,
    { namespace, cluster }
  );
  const [configMaps, error] = configMapQuery;
  const configMapState = configMapList.state;
  const configMapsBySettings = limitedOnlyBySettings(configMapList);
  const rootVerified = !namespaceLoading && where === 'known' && configMapState === 'complete';
  // Keyed by value, as the lists above.
  const othersKey = JSON.stringify(otherMeshConfigs);
  const otherNamespaces = useMemo(
    () => (JSON.parse(othersKey) as MeshConfigReaders[]).map(o => o.namespace),
    [othersKey]
  );
  // Each istiod elsewhere reads the mesh config of its own namespace. With
  // none, this is the list above, so no request is added.
  const { query: otherQuery } = useCoveredList(K8s.ResourceClasses.ConfigMap, {
    namespace: otherNamespaces.length ? otherNamespaces : namespace,
    cluster,
  });
  const [otherConfigMaps] = otherQuery;
  // One namespace failing says nothing of the others, so each is judged alone.
  const { clusters, limitFor } = useReadScope();
  const otherRequest = requestOf(K8s.ResourceClasses.ConfigMap, otherNamespaces);
  const otherReads = otherNamespaces
    .map(ns => readFor(otherQuery, otherRequest, { cluster, namespace: ns }, clusters, limitFor))
    .join(',');

  return useMemo(() => {
    // Another selected cluster may not have answered yet though items arrived.
    const others: MeshConfigReaders[] = JSON.parse(othersKey);
    if (namespaceLoading || configMapState === 'loading' || configMaps === null) {
      const configLoading = namespaceLoading || configMapState === 'loading' || !error;
      return {
        rootNamespace: meshRootNamespace(undefined),
        namespace,
        loading: configLoading,
        configLoading,
        error,
        rootVerified: rootVerified && others.length === 0,
        rootWhy: rootUnconfirmedWhy(where),
        where,
        runningMeshConfigs: runningKey ? runningKey.split(',') : [],
        sharesMeshConfig,
        managed,
        elsewhere: otherNamespaces,
        configMapsBySettings,
      };
    }

    const stopped = stoppedKey ? stoppedKey.split(',') : [];
    const running = runningKey ? runningKey.split(',') : [];
    const candidate = pickMeshConfigMap(configMaps as any[], stopped);
    const meshConfig = parseMeshConfig((candidate?.jsonData as any)?.data?.mesh);
    const rootNamespace = meshRootNamespace(meshConfig);
    // Per-revision mesh configs that disagree on the root leave it open, and
    // so do istiods elsewhere that take another.
    const states = otherReads ? otherReads.split(',') : [];
    const verdict = meshRootVerdict({
      own: rootVerified,
      agree: meshRootsAgree(configMaps as any[], stopped, running, sharesMeshConfig),
      namespace,
      root: rootNamespace,
      where,
      others,
      readOf: ns => states[otherNamespaces.indexOf(ns)] as ListState,
      configMaps: otherConfigMaps as any[] | null,
    });

    return {
      meshConfig,
      rootNamespace,
      namespace,
      defaultConfig: meshConfig?.defaultConfig as MeshDefaultConfig | undefined,
      sourceName: candidate?.metadata.name,
      loading: verdict.rootLoading,
      configLoading: false,
      error,
      rootVerified: verdict.rootVerified,
      rootWhy: verdict.rootWhy,
      rootCandidates: verdict.rootCandidates,
      where,
      runningMeshConfigs: running,
      sharesMeshConfig,
      managed,
      elsewhere: otherNamespaces,
      configMapsBySettings,
    };
  }, [
    namespace,
    namespaceLoading,
    where,
    sharesMeshConfig,
    managed,
    configMaps,
    error,
    rootVerified,
    configMapsBySettings,
    configMapState,
    stoppedKey,
    runningKey,
    othersKey,
    otherNamespaces,
    otherConfigMaps,
    otherReads,
  ]);
}

export { isForbidden } from './access';
