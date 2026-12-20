/**
 * One table's rows from a list read cluster by cluster (PerClusterList).
 * Kept free of Headlamp and React imports so it can be tested without a browser.
 */

/** What one cluster's list has answered. */
export interface ClusterResult<T> {
  /** Null while the cluster has not answered. */
  items: T[] | null;
  errors: unknown[];
  /** Some of what was asked of the cluster has not answered yet. */
  pending: boolean;
}

/**
 * The errors to report from a cluster's list. A 404 is left out: the cluster
 * does not have the kind, so it has none to show.
 */
export function reportedErrors<E>(errors: readonly E[] | null | undefined): E[] {
  return (errors ?? []).filter(error => (error as { status?: number }).status !== 404);
}

/**
 * The rows and errors of the selected clusters. Rows show as they arrive; the
 * table is loading (`items` null) only while there is none and a cluster has
 * still to answer, so that "no data" waits for every one.
 */
export function mergeClusterResults<T>(
  clusters: readonly string[],
  results: Readonly<Record<string, ClusterResult<T> | undefined>>
): { items: T[] | null; errors: unknown[] } {
  const items = clusters.flatMap(cluster => results[cluster]?.items ?? []);
  const errors = clusters.flatMap(cluster => results[cluster]?.errors ?? []);
  const pending = clusters.some(cluster => results[cluster]?.pending ?? true);
  return { items: items.length === 0 && pending ? null : items, errors };
}
