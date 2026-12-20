import { renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { L7Subject } from '../lib/l7decision';
import { useWaypointIdentity } from '../lib/useWaypointIdentity';

const mocks = vi.hoisted(() => ({
  mesh: {} as any,
  items: {} as Record<string, unknown[]>,
}));

vi.mock('@kinvolk/headlamp-plugin/lib', () => ({
  K8s: {
    ResourceClasses: {
      Pod: 'Pod',
      Service: 'Service',
      Namespace: Object.assign('Namespace', { useGet: () => [null, null] }),
      GatewayClass: 'GatewayClass',
    },
  },
}));
vi.mock('../lib/detect', () => ({ useMeshStatus: () => mocks.mesh }));
vi.mock('../lib/injection', () => ({
  useSidecarInjectors: () => ({ injectors: [], loading: false }),
}));
vi.mock('../lib/meshConfig', () => ({
  useMeshConfig: () => ({
    rootNamespace: 'istio-system',
    rootVerified: true,
    loading: false,
  }),
}));
vi.mock('../lib/useReadScope', () => ({
  useCoveredList: (kind: string) => ({
    query: { items: mocks.items[String(kind)] ?? [] },
    list: { state: 'complete' },
  }),
}));

const policy: L7Subject = {
  metadata: { namespace: 'shop' },
  spec: {
    action: 'ALLOW',
    rules: [{ from: [{ source: { principals: ['cluster.local/ns/shop/sa/web'] } }] }],
  } as any,
  targetRefs: [],
  attachmentKind: 'namespace',
  l7Requirements: [],
  selectorLabels: {},
};

const gateway = (className: string) => ({
  metadata: { name: 'gw', namespace: 'shop', generation: 1 },
  jsonData: {
    spec: {
      gatewayClassName: className,
      listeners: [{ port: 15008, protocol: 'HBONE' }],
    },
    status: {
      addresses: [{ value: '10.0.0.1' }],
      conditions: [{ type: 'Programmed', status: 'True', observedGeneration: 1 }],
    },
  },
});

const check = () => renderHook(() => useWaypointIdentity(policy)).result.current.state;

beforeEach(() => {
  mocks.mesh = {
    ambientEnabled: false,
    ztunnelUnknown: true,
    gateways: [],
    gatewayListState: 'complete',
    loading: false,
  };
  mocks.items = {
    Namespace: [{ metadata: { name: 'shop', labels: { 'istio.io/use-waypoint': 'gw' } } }],
  };
});

describe('useWaypointIdentity', () => {
  it('finds none where all was read, though ztunnel was not', () => {
    expect(check()).toBe('none');
  });

  it('stays open for a Service bound to a Gateway that may be a waypoint', () => {
    mocks.mesh.gateways = [gateway('istio-east-west')];
    mocks.items.GatewayClass = [
      {
        metadata: { name: 'istio-east-west' },
        jsonData: { spec: { controllerName: 'istio.io/eastwest-controller' } },
      },
    ];
    mocks.items.Pod = [
      {
        metadata: {
          namespace: 'shop',
          labels: { app: 'a' },
          annotations: { 'ambient.istio.io/redirection': 'enabled' },
        },
        jsonData: { spec: { containers: [{ name: 'app' }] }, status: { phase: 'Running' } },
      },
    ];
    mocks.items.Service = [
      {
        metadata: { name: 'a', namespace: 'shop' },
        jsonData: { spec: { selector: { app: 'a' } } },
      },
    ];
    expect(check()).toBe('unchecked');
  });
});
