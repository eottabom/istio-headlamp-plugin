/**
 * Which clusters useWaypoints lists GatewayClasses on. Headlamp's list is a
 * stand-in that fails as v0.46 does over several clusters: it checks the API
 * version on the first one only, and lists nothing anywhere when that fails.
 */
import { renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WAYPOINT_CONTROLLER } from '../lib/labels';
import { useWaypoints } from '../lib/useWaypoints';

const ISTIO_CLASS = {
  metadata: { name: 'istio-waypoint' },
  jsonData: { spec: { controllerName: WAYPOINT_CONTROLLER } },
  cluster: 'mesh',
};

vi.mock('@kinvolk/headlamp-plugin/lib', () => ({
  K8s: {
    useSelectedClusters: () => ['bare', 'mesh'],
    ResourceClasses: {
      GatewayClass: {
        kind: 'GatewayClass',
        isNamespaced: false,
        apiVersion: ['gateway.networking.k8s.io/v1', 'gateway.networking.k8s.io/v1beta1'],
        useList: ({ cluster }: { cluster?: string } = {}) => {
          const failed = (cluster ?? 'bare') === 'bare';
          const error = failed ? { status: 404, cluster: 'bare' } : null;
          return {
            items: failed ? [] : [ISTIO_CLASS],
            error,
            errors: error ? [error] : [],
            clusterResults: failed ? {} : { mesh: { isLoading: false } },
            isFetching: false,
          };
        },
      },
    },
  },
}));
vi.mock('../lib/allowedNamespaces', () => ({ getAllowedNamespaces: () => [] }));

const gateway = {
  metadata: { name: 'waypoint', namespace: 'default' },
  jsonData: { spec: { gatewayClassName: 'istio-waypoint' } },
  cluster: 'mesh',
};

beforeEach(() => {
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => undefined });
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('useWaypoints', () => {
  it("reads only the page's cluster, so one without Gateway API first changes nothing", () => {
    const { result } = renderHook(() => useWaypoints([gateway], 'mesh'));
    expect(result.current.waypoints).toEqual([gateway]);
    expect(result.current.undecided).toEqual([]);
    expect(result.current.classesFor(gateway)).toEqual([ISTIO_CLASS]);
    expect(result.current.loading).toBe(false);
  });
});
