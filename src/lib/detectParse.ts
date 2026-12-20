/** Accept the Istio API group and its subdomains, but not lookalike domains. */
export function isIstioCrdGroup(group: string): boolean {
  return group === 'istio.io' || group.endsWith('.istio.io');
}

/** Whether an API discovery answer (`GET /apis`) lists an Istio group. */
export function hasIstioGroup(discovery: unknown): boolean {
  const { groups } = (discovery ?? {}) as { groups?: { name?: string }[] };
  return (groups ?? []).some(group => isIstioCrdGroup(group.name ?? ''));
}
