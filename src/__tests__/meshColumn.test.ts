/**
 * The Mesh column added to Headlamp's Pod list. Headlamp v0.45 and v0.46
 * redraw a cell only when its column value changes, and search every column
 * whose value is text, so the value is the pod object itself.
 */
import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { meshColumnsProcessor } from '../integration/tableColumns';
import { resetSharedZtunnelPresence } from '../lib/sharedZtunnelPresence';

const lists = vi.hoisted(() => ({
  Namespace: [] as any[],
  Pod: [] as any[],
  ReplicaSet: [] as any[],
}));
const ztunnel = vi.hoisted(() => vi.fn(() => 'missing'));

vi.mock('@kinvolk/headlamp-plugin/lib', () => ({
  K8s: { ResourceClasses: { Namespace: 'Namespace', Pod: 'Pod', ReplicaSet: 'ReplicaSet' } },
  Router: { createRouteURL: () => '/' },
}));
vi.mock('../resources/base', () => ({ IstioObject: class {} }));
vi.mock('../components/common/SpecSection', () => ({ LabelPairs: () => null }));
vi.mock('../lib/detect', () => ({ useZtunnelPresence: ztunnel }));
vi.mock('../lib/injection', () => ({ useSidecarInjectors: () => null }));
// Shaped like Headlamp's list result: it destructures, but is not an array.
vi.mock('../lib/useReadScope', () => ({
  useCoveredList: (kind: 'Namespace' | 'Pod' | 'ReplicaSet') => ({
    query: {
      items: lists[kind],
      *[Symbol.iterator]() {
        yield lists[kind];
        yield null;
      },
    },
  }),
  useReadScope: () => ({ clusters: [], limitFor: () => undefined }),
}));

const column = (id: string) =>
  meshColumnsProcessor.processor({ id, columns: [] }).find((c: any) => c.id === 'istio-mesh');

describe('Mesh column', () => {
  it('redraws the Pod cell whenever Headlamp replaces the pod', () => {
    const pod = { metadata: { name: 'a' } };
    const updated = { metadata: { name: 'a' } };
    const mesh = column('headlamp-pods');
    expect(mesh.getValue(pod)).toBe(pod);
    expect(mesh.getValue(updated)).not.toBe(mesh.getValue(pod));
  });

  it('keeps the column out of search, sort and filter', () => {
    for (const id of ['headlamp-pods', 'headlamp-workloads']) {
      const mesh = column(id);
      expect(typeof mesh.getValue({})).not.toBe('string');
      expect(mesh.sort).toBe(false);
      expect(mesh.disableFiltering).toBe(true);
    }
  });
});

describe('Mesh cells with no ztunnel in the cluster', () => {
  const namespace = {
    metadata: { name: 'shop', labels: { 'istio.io/dataplane-mode': 'ambient' } },
    jsonData: { metadata: { name: 'shop', labels: { 'istio.io/dataplane-mode': 'ambient' } } },
  };
  const pod = (name: string, redirection?: string) => {
    const metadata = {
      name,
      namespace: 'shop',
      labels: { app: 'reviews' },
      annotations: redirection ? { 'ambient.istio.io/redirection': redirection } : {},
    };
    const jsonData = {
      metadata,
      spec: { containers: [{ name: 'app' }] },
      status: { phase: 'Running', podIP: '10.0.0.1' },
    };
    return { metadata, jsonData, spec: jsonData.spec, status: jsonData.status };
  };
  beforeEach(() => {
    lists.Namespace = [namespace];
    lists.Pod = [];
    lists.ReplicaSet = [];
    ztunnel.mockClear();
    resetSharedZtunnelPresence();
  });

  it('warns on a Pod marked enrolled', () => {
    render(column('headlamp-pods').render(pod('a', 'enabled')));
    expect(screen.getByText('Ambient, no ztunnel')).toBeTruthy();
  });

  // Reading the mesh status per row costs; a Pod with no mark has no use for it.
  it('asks nothing about ztunnel for a Pod with no mark', () => {
    render(column('headlamp-pods').render(pod('b')));
    expect(ztunnel).not.toHaveBeenCalled();
    expect(screen.queryByText('Ambient, no ztunnel')).toBeNull();
  });

  it('warns on a workload with a Pod marked enrolled', () => {
    lists.Pod = [pod('a', 'enabled')];
    const workload = {
      metadata: { name: 'reviews', namespace: 'shop' },
      jsonData: { spec: { selector: { matchLabels: { app: 'reviews' } } } },
    };
    render(column('headlamp-workloads').render(workload));
    expect(screen.getByText('Ambient, no ztunnel')).toBeTruthy();
  });

  // Its selector matches, but another Deployment's ReplicaSet runs it.
  it('leaves out of a Deployment row a Pod another Deployment runs', () => {
    const theirs = pod('a', 'enabled');
    const ref = {
      apiVersion: 'apps/v1',
      kind: 'ReplicaSet',
      name: 'rs',
      uid: 'r2',
      controller: true,
    };
    (theirs.metadata as any).ownerReferences = [ref];
    lists.Pod = [theirs];
    lists.ReplicaSet = [
      {
        metadata: { name: 'rs', namespace: 'shop', uid: 'r2' },
        jsonData: {
          metadata: {
            ownerReferences: [{ kind: 'Deployment', name: 'other', uid: 'd2', controller: true }],
          },
        },
      },
    ];
    const workload = {
      metadata: { name: 'reviews', namespace: 'shop', uid: 'd1' },
      jsonData: { kind: 'Deployment', spec: { selector: { matchLabels: { app: 'reviews' } } } },
    };
    render(column('headlamp-workloads').render(workload));
    expect(screen.queryByText('Ambient, no ztunnel')).toBeNull();
    expect(screen.getByText('—')).toBeTruthy();
  });
});
