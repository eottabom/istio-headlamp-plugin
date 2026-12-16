import { describe, expect, it } from 'vitest';
import {
  isCniDaemonSet,
  isZtunnelDaemonSet,
  pickDaemonSet,
  ztunnelPresence,
  ztunnelsFound,
} from '../lib/ztunnelPresence';

const ds = (name: string, labels: Record<string, string> = {}, numberReady?: number) => ({
  metadata: { name, labels },
  ...(numberReady === undefined ? {} : { status: { numberReady } }),
});

describe('ztunnelPresence', () => {
  // The chart labels it from 1.24, and from 1.25 names it by resourceName or the release name.
  it('finds ztunnel by its chart label or its default name', () => {
    expect(isZtunnelDaemonSet(ds('zt', { 'app.kubernetes.io/name': 'ztunnel' }))).toBe(true);
    expect(isZtunnelDaemonSet(ds('ztunnel'))).toBe(true);
    expect(isZtunnelDaemonSet(ds('ztunnel-exporter'))).toBe(false);
  });

  it('finds one whatever state the cluster-wide list is in', () => {
    for (const clusterWide of ['complete', 'partial', 'loading', 'unreadable'] as const) {
      expect(ztunnelPresence({ found: [ds('ztunnel')], clusterWide })).toBe('found');
    }
  });

  // A DaemonSet that schedules nothing, or whose Pods all crash, captures nothing.
  it('says not-ready only when every ztunnel found reports no ready Pod', () => {
    expect(ztunnelPresence({ found: [ds('ztunnel', {}, 0)], clusterWide: 'complete' })).toBe(
      'not-ready'
    );
    expect(
      ztunnelPresence({
        found: [ds('ztunnel', {}, 0), ds('ztunnel', {}, 2)],
        clusterWide: 'complete',
      })
    ).toBe('found');
    expect(ztunnelPresence({ found: [ds('ztunnel')], clusterWide: 'complete' })).toBe('found');
  });

  // One left behind where the narrow search looks, while the one in use runs
  // in a namespace the cluster-wide list has not shown yet.
  it('waits for the whole cluster-wide list before saying no ztunnel is ready', () => {
    const stale = [ds('ztunnel', {}, 0)];
    expect(ztunnelPresence({ found: stale, clusterWide: 'loading' })).toBe('checking');
    for (const clusterWide of ['partial', 'unreadable'] as const) {
      expect(ztunnelPresence({ found: stale, clusterWide })).toBe('unknown');
    }
  });

  // One left behind where the narrow search looks, while the one in use runs
  // in a namespace the cluster-wide list has not shown yet.
  it('does not call a ztunnel with no ready Pod the only one before the cluster-wide list is whole', () => {
    const stale = [ds('ztunnel', {}, 0)];
    expect(ztunnelPresence({ found: stale, clusterWide: 'loading' })).toBe('checking');
    for (const clusterWide of ['partial', 'unreadable'] as const) {
      expect(ztunnelPresence({ found: stale, clusterWide })).toBe('unknown');
    }
  });

  // Reading is not failing: loading says "being checked", not "could not be checked".
  it('says missing only once the whole cluster-wide list came back without one', () => {
    expect(ztunnelPresence({ found: [], clusterWide: 'complete' })).toBe('missing');
    expect(ztunnelPresence({ found: [], clusterWide: 'complete', loading: true })).toBe('missing');
    expect(ztunnelPresence({ found: [], clusterWide: 'loading' })).toBe('checking');
    expect(ztunnelPresence({ found: [], clusterWide: 'partial', loading: true })).toBe('checking');
    for (const clusterWide of ['partial', 'unreadable'] as const) {
      expect(ztunnelPresence({ found: [], clusterWide })).toBe('unknown');
    }
  });
});

describe('ztunnelsFound', () => {
  const at = (namespace: string, name: string, labels: Record<string, string> = {}) => ({
    metadata: { namespace, name, labels },
    jsonData: { metadata: { namespace, name, labels }, status: { numberReady: 1 } },
  });

  it('counts the narrow pick once when the cluster-wide list returns it too', () => {
    const found = ztunnelsFound(at('istio-system', 'ztunnel'), [
      at('istio-system', 'ztunnel'),
      at('ztunnel', 'ztunnel'),
    ]);
    expect(found.map(ds => ds.metadata?.namespace)).toEqual(['istio-system', 'ztunnel']);
    // The object as Kubernetes returned it, where the ready count is.
    expect(found[0].status?.numberReady).toBe(1);
  });

  // The narrow copy can still hold one the cluster-wide list saw deleted.
  it('takes the cluster-wide list alone once it is whole', () => {
    expect(ztunnelsFound(at('istio-system', 'ztunnel'), [], true)).toEqual([]);
    expect(ztunnelsFound(at('istio-system', 'ztunnel'), [], false)).toHaveLength(1);
  });

  it('keeps only ztunnel, and works before either list answers', () => {
    expect(
      ztunnelsFound(at('istio-system', 'ztunnel-exporter'), [at('mon', 'node-exporter')])
    ).toEqual([]);
    expect(ztunnelsFound(null, null)).toEqual([]);
    expect(
      ztunnelsFound(null, [at('mesh', 'zt', { 'app.kubernetes.io/name': 'ztunnel' })])
    ).toHaveLength(1);
  });
});

describe('isCniDaemonSet', () => {
  it('matches the chart label or a name starting istio-cni, in any namespace', () => {
    const ds = (name: string, labels?: Record<string, string>) => ({
      metadata: { name, namespace: 'cni', labels },
    });
    expect(isCniDaemonSet(ds('istio-cni-node'))).toBe(true);
    expect(isCniDaemonSet(ds('node-agent', { 'k8s-app': 'istio-cni-node' }))).toBe(true);
    expect(isCniDaemonSet(ds('calico-node'))).toBe(false);
    expect(isCniDaemonSet(ds('ztunnel'))).toBe(false);
  });
});

describe('pickDaemonSet', () => {
  const ds = (namespace: string, ready?: number) => ({
    jsonData: { metadata: { name: 'ztunnel', namespace }, status: { numberReady: ready } },
  });
  const old = ds('istio-system', 0);
  const live = ds('ztunnel', 3);

  it('keeps the object as listed, preferring one with a ready Pod', () => {
    expect(pickDaemonSet([old], [old, live], false, isZtunnelDaemonSet)).toBe(live);
    expect(pickDaemonSet([old], null, false, isZtunnelDaemonSet)).toBe(old);
  });

  it('reads the cluster-wide list alone once complete', () => {
    expect(pickDaemonSet([old], [], true, isZtunnelDaemonSet)).toBeNull();
    expect(pickDaemonSet([], [live], true, isZtunnelDaemonSet)).toBe(live);
  });
});
