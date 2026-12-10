/**
 * Where a Pod is in its lifecycle, from its status alone. Kept free of
 * Headlamp and React imports so the rules can be tested without them.
 */

/** The pod has finished (Succeeded or Failed): Kubernetes keeps it, but it no longer runs. */
export function podFinished(pod: { jsonData?: any } | undefined | null): boolean {
  const phase = pod?.jsonData?.status?.phase;
  return phase === 'Succeeded' || phase === 'Failed';
}

/** The pod waits for its network (no IP yet), so istio-cni has not seen it. */
export function podNotStarted(pod: { jsonData?: any } | undefined | null): boolean {
  const status = pod?.jsonData?.status;
  return status?.phase === 'Pending' && !status?.podIP;
}
