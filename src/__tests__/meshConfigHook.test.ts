/**
 * The hook wiring of useMeshConfig: which namespaces' ConfigMaps it reads,
 * and how their answers reach the root it reports. The decisions themselves
 * are tested in meshConfigParse.test.ts; here Headlamp's lists and the istiod
 * lookup are stand-ins.
 */
import { renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useMeshConfig } from '../lib/meshConfig';
import { rootUnconfirmedWhy } from '../lib/meshConfigParse';

const cm = (namespace: string, name: string, mesh?: string) => ({
  metadata: { name, namespace },
  jsonData: { metadata: { name, namespace }, data: mesh ? { mesh } : {} },
});

/** A `useList` result: answered with `items`, or failed with `errors`. */
const answer = (items: unknown[] | null, errors: unknown[] = []) => {
  const q: any = {
    items,
    error: errors[0] ?? null,
    errors,
    clusterResults: items && items.length ? { c: { isLoading: false } } : {},
    isFetching: false,
  };
  q[Symbol.iterator] = function* () {
    yield items;
    yield q.error;
  };
  return q;
};

const fake = vi.hoisted(() => ({
  /** The answer for each `namespace` option, keyed by its JSON. */
  lists: {} as Record<string, unknown>,
  controlPlane: {} as Record<string, unknown>,
}));

vi.mock('@kinvolk/headlamp-plugin/lib', () => ({
  K8s: {
    useSelectedClusters: () => ['c'],
    ResourceClasses: {
      ConfigMap: {
        kind: 'ConfigMap',
        isNamespaced: true,
        apiVersion: 'v1',
        useList: (options: { namespace: unknown }) => fake.lists[JSON.stringify(options.namespace)],
      },
    },
  },
}));
vi.mock('../lib/allowedNamespaces', () => ({ getAllowedNamespaces: () => [] }));
vi.mock('../lib/controlPlane', () => ({ useControlPlaneNamespace: () => fake.controlPlane }));

const OPS = { namespace: 'istio-ops', stopped: [], running: ['istio'], shared: false };
const controlPlane = (others: unknown[], running = ['istio'], where = 'known') => ({
  namespace: 'istio-system',
  loading: false,
  where,
  sharesMeshConfig: false,
  managed: false,
  stoppedMeshConfigs: [],
  runningMeshConfigs: running,
  otherMeshConfigs: others,
});
const SYSTEM = answer([cm('istio-system', 'istio', 'rootNamespace: istio-system')]);

beforeEach(() => {
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => undefined });
});
afterEach(() => {
  fake.lists = {};
  vi.unstubAllGlobals();
});

describe('useMeshConfig', () => {
  it('confirms the root with no istiod elsewhere, from the one list', () => {
    fake.controlPlane = controlPlane([]);
    fake.lists = { '"istio-system"': SYSTEM };
    const { result } = renderHook(() => useMeshConfig('c'));
    expect(result.current).toMatchObject({
      rootNamespace: 'istio-system',
      rootVerified: true,
      loading: false,
    });
  });

  it('reads the other namespace and names the root its istiod takes', () => {
    fake.controlPlane = controlPlane([OPS]);
    fake.lists = {
      '"istio-system"': SYSTEM,
      '["istio-ops"]': answer([cm('istio-ops', 'istio', 'rootNamespace: ops-root')]),
    };
    const { result } = renderHook(() => useMeshConfig('c'));
    expect(result.current).toMatchObject({
      rootVerified: false,
      loading: false,
      rootWhy: 'the istiod in istio-ops takes ops-root as the root',
      rootCandidates: ['istio-system', 'ops-root'],
    });
  });

  // Proxy Configs needs only its own namespace, so it does not wait.
  it('waits for the other namespace, but only for the root', () => {
    fake.controlPlane = controlPlane([OPS]);
    fake.lists = { '"istio-system"': SYSTEM, '["istio-ops"]': answer(null) };
    const { result } = renderHook(() => useMeshConfig('c'));
    expect(result.current).toMatchObject({
      rootVerified: false,
      loading: true,
      configLoading: false,
      defaultConfig: undefined,
      sourceName: 'istio',
    });
  });

  it('names the other namespace beside revisions here that disagree', () => {
    fake.controlPlane = controlPlane([OPS], ['istio', 'istio-canary']);
    fake.lists = {
      '"istio-system"': answer([
        cm('istio-system', 'istio', 'rootNamespace: a'),
        cm('istio-system', 'istio-canary', 'rootNamespace: b'),
      ]),
      '["istio-ops"]': answer(null, [{ status: 403, cluster: 'c', namespace: 'istio-ops' }]),
    };
    const { result } = renderHook(() => useMeshConfig('c'));
    expect(result.current.rootVerified).toBe(false);
    expect(result.current.rootWhy).toBe(
      'the mesh configs in istio-system disagree, one cannot be parsed, or a shared one may set the root; another istiod runs in istio-ops, and its mesh config could not be read'
    );
  });

  // Others that agree do not confirm a root this istiod's own lookup left open.
  it('leaves the root open where its own istiod was not found', () => {
    fake.controlPlane = controlPlane([OPS], ['istio'], 'istio-system-unread');
    fake.lists = {
      '"istio-system"': SYSTEM,
      '["istio-ops"]': answer([cm('istio-ops', 'istio', 'rootNamespace: istio-system')]),
    };
    const { result } = renderHook(() => useMeshConfig('c'));
    expect(result.current).toMatchObject({
      rootVerified: false,
      loading: false,
      rootWhy: rootUnconfirmedWhy('istio-system-unread'),
    });
  });
});
