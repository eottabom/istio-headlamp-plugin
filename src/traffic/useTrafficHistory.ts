import { Utils } from '@kinvolk/headlamp-plugin/lib';
import { useEffect, useState } from 'react';
import { promRangeQuery } from '../lib/prometheus';
import { History, historyFromResult } from '../lib/trafficParse';
import { historyRange } from '../lib/trafficQuery';

export type TrafficHistory =
  | { status: 'loading' }
  | { status: 'ready'; history: History }
  | { status: 'error'; error: string };

/**
 * The last 24 h of the selected node or edge: one range query (from historyQuery or
 * flowHistoryQuery) when it is selected, none before. A selection read again within a
 * minute reuses the last answer.
 */
const cache = new Map<string, { at: number; history: History }>();
const CACHE_MS = 60_000;

export function useTrafficHistory(prefix: string | null, query: string | null): TrafficHistory {
  const cluster = Utils.getCluster() ?? '';
  const key = query ? `${cluster}|${prefix}|${query}` : '';
  const [state, setState] = useState<{ key: string; value: TrafficHistory } | null>(null);

  useEffect(() => {
    if (!prefix || !cluster || !query) return;
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < CACHE_MS) {
      setState({ key, value: { status: 'ready', history: hit.history } });
      return;
    }
    let alive = true;
    const range = historyRange(Date.now());
    promRangeQuery(cluster, prefix, query, range)
      .then(result => {
        const history = historyFromResult(result, range);
        cache.set(key, { at: Date.now(), history });
        if (alive) setState({ key, value: { status: 'ready', history } });
      })
      .catch(e => {
        const error =
          (e as { status?: number }).status === 403
            ? 'Not allowed to read Prometheus'
            : (e as Error).message ?? 'query failed';
        if (alive) setState({ key, value: { status: 'error', error } });
      });
    return () => {
      alive = false;
    };
  }, [key]);

  return state?.key === key ? state.value : { status: 'loading' };
}
