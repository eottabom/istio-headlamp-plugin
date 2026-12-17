import { useCallback, useEffect, useState } from 'react';
import { forgetPrometheus, promQuery } from '../lib/prometheus';
import { clusterIdFromResult, Flow, flowsFromResult } from '../lib/trafficParse';
import {
  clusterIdQuery,
  namespaceTrafficQuery,
  Window,
  workloadTrafficQuery,
} from '../lib/trafficQuery';

export interface TrafficData {
  status: 'idle' | 'loading' | 'ready' | 'error';
  flows: Flow[];
  error?: string;
  /** When the data was read, and how long the query took. */
  at?: Date;
  ms?: number;
}

const EMPTY: TrafficData = { status: 'idle', flows: [] };

/** Reads are kept a minute, so going back up a level does not query again. */
const CACHE_MS = 60_000;
const cache = new Map<string, { at: number; data: TrafficData }>();

/**
 * Traffic in `cluster` between namespaces, or between workloads: those of `namespaces`,
 * or of the whole cluster when none is given. One query per read; nothing reads again
 * until `refresh`, or the level, the namespaces or the window change. A new window keeps
 * the flows of the last one while it loads, so that the map and its selection stay.
 */
export function useTrafficData(
  cluster: string,
  prefix: string | null,
  level: 'namespace' | 'workload',
  namespaces: string[],
  window: Window
) {
  const scope = `${cluster}|${prefix}|${level}|${namespaces.join(',')}`;
  const key = `${scope}|${window}`;
  const [state, setState] = useState({ key: '', scope: '', data: EMPTY });

  const read = useCallback(
    async (force: boolean) => {
      if (!prefix || !cluster) return;
      const hit = cache.get(key);
      if (!force && hit && Date.now() - hit.at < CACHE_MS) {
        setState({ key, scope, data: hit.data });
        return;
      }
      setState(prev => ({
        key,
        scope,
        data: { ...(prev.scope === scope ? prev.data : EMPTY), status: 'loading' },
      }));
      const started = performance.now();
      const byWorkload = level === 'workload';
      try {
        const bytes = await promQuery(
          cluster,
          prefix,
          byWorkload ? workloadTrafficQuery(namespaces, window) : namespaceTrafficQuery(window)
        );
        const data: TrafficData = {
          status: 'ready',
          flows: flowsFromResult(bytes),
          at: new Date(),
          ms: Math.round(performance.now() - started),
        };
        cache.set(key, { at: Date.now(), data });
        setState(prev => (prev.key === key ? { key, scope, data } : prev));
      } catch (e) {
        // Not a refusal: the service may be gone, so the next open looks for it again.
        if ((e as { status?: number }).status !== 403) forgetPrometheus(cluster);
        const error =
          (e as { status?: number }).status === 403
            ? 'Not allowed to read Prometheus through the API server (services/proxy)'
            : (e as Error).message ?? 'query failed';
        setState(prev =>
          prev.key === key ? { key, scope, data: { ...prev.data, status: 'error', error } } : prev
        );
      }
    },
    [key]
  );

  useEffect(() => {
    read(false);
  }, [read]);

  const data =
    state.key === key
      ? state.data
      : state.scope === scope
      ? { ...state.data, status: 'loading' as const }
      : EMPTY;
  return { ...data, refresh: () => read(true) };
}

/** Istio cluster IDs found, by cluster and Prometheus: one never changes for a cluster. */
const clusterIds = new Map<string, Promise<string | null | undefined>>();

/**
 * The Istio cluster ID of `cluster`, by its Prometheus (clusterIdQuery). Null when the
 * answer names none or several, undefined when the read failed and the ID is not known:
 * both asked again next time, as traffic may have started since.
 */
export function readClusterId(cluster: string, prefix: string): Promise<string | null | undefined> {
  const key = `${cluster}|${prefix}`;
  let id = clusterIds.get(key);
  if (!id) {
    id = promQuery(cluster, prefix, clusterIdQuery()).then(clusterIdFromResult, () => undefined);
    clusterIds.set(key, id);
    id.then(v => {
      if (!v) clusterIds.delete(key);
    });
  }
  return id;
}
