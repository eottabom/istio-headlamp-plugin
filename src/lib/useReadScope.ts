import { K8s } from '@kinvolk/headlamp-plugin/lib';
import type { KubeObject } from '@kinvolk/headlamp-plugin/lib/k8s/cluster';
import { useMemo, useRef } from 'react';
import { getAllowedNamespaces } from './allowedNamespaces';
import {
  ListCoverage,
  listCoverage,
  NamespaceLimit,
  readNamespaceLimit,
  requestOf,
  strictestLimit,
} from './readScope';

/** The selected clusters and how the settings limit the namespaces read in each. */
export interface ReadScope {
  clusters: string[];
  limitFor: (cluster?: string) => NamespaceLimit;
}

function browserStorage(): Storage | undefined {
  try {
    return typeof localStorage === 'undefined' ? undefined : localStorage;
  } catch {
    return undefined;
  }
}

/**
 * The read scope of the selected clusters (see readScope.ts). The settings are
 * read on each render, which is cheap; the result keeps its identity while
 * they stay the same, so it can sit in a memo's dependencies.
 */
export function useReadScope(): ReadScope {
  const clusters = K8s.useSelectedClusters();
  const storage = browserStorage();
  const limits = clusters.map(c => readNamespaceLimit(c, getAllowedNamespaces, storage));
  const key = JSON.stringify([clusters, limits]);
  return useMemo(() => {
    const byCluster = new Map(clusters.map((c, i) => [c, limits[i]]));
    // A view in one cluster may not name it; then assume the strictest limit.
    const unnamed = strictestLimit(limits);
    const limitFor = (cluster?: string) => byCluster.get(cluster ?? '') ?? unnamed;
    return { clusters, limitFor };
    // Keyed by value: the limits are read anew on every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
}

/** Headlamp's `useList` result for instances of `K`. */
type ListResult<K extends KubeObject> = ReturnType<typeof KubeObject.useList<K>>;

/**
 * Lists `kind` with Headlamp's `useList` and says how far the result can be
 * trusted (`list`), the cluster settings included. What the list needs is
 * what it asked for (`requestOf`). The one way to list in this plugin, so
 * every result comes with its state; a lint rule keeps it so.
 */
export function useCoveredList<K extends KubeObject>(
  kind: (new (...args: any) => K) & typeof KubeObject<any>,
  // `clusters` would list clusters the coverage does not count; use `cluster`.
  options?: Omit<NonNullable<Parameters<typeof KubeObject.useList<K>>[0]>, 'clusters'>
): { query: ListResult<K>; list: ListCoverage } {
  const query = useSteadyList(kind.useList<K>(options));
  const { clusters, limitFor } = useReadScope();
  const list = listCoverage(
    query,
    requestOf(kind, options?.namespace),
    options?.cluster ? [options.cluster] : clusters,
    limitFor
  );
  return { query, list };
}

/** The same value, or arrays of the same elements. */
const sameValue = (x: unknown, y: unknown) =>
  x === y ||
  (Array.isArray(x) &&
    Array.isArray(y) &&
    x.length === y.length &&
    x.every((item, i) => item === y[i]));

/** What `const [items, error] = result` reads, which the fields need not match. */
const yields = (o: object) => (Symbol.iterator in o ? [...(o as Iterable<unknown>)] : []);

/**
 * Whether two list results say the same: every field the same value, an
 * array field (`items`, `errors`) the same elements, and the same values when
 * destructured. Headlamp's `items` is `[]` while an endpoint fails, though the
 * destructured list is still the last one read.
 */
export function sameList(a: object, b: object): boolean {
  if (a === b) return true;
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  const ya = yields(a);
  const yb = yields(b);
  return (
    [...keys].every(key => sameValue((a as any)[key], (b as any)[key])) &&
    ya.length === yb.length &&
    ya.every((value, i) => sameValue(value, yb[i]))
  );
}

/**
 * The list result, kept while it says the same (`sameList`). Headlamp builds
 * a new result, and a new `errors` array, on every render, though the lists
 * in it keep their identity: `items` and `clusterResults` come from TanStack's
 * `combine`, which keeps an equal value's identity (`replaceEqualDeep`).
 * Kept, the result can sit in a memo's dependencies. The ref is written while
 * rendering: a render React throws away can only leave a result equal to
 * the one the next render reads.
 */
function useSteadyList<T extends object>(result: T): T {
  const kept = useRef(result);
  if (!sameList(kept.current, result)) kept.current = result;
  return kept.current;
}
