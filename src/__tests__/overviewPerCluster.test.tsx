/**
 * With several clusters selected, each Mesh Overview section judges its
 * Gateways by that cluster's GatewayClasses alone.
 */
import { render } from '@testing-library/react';
import { ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { MeshOverview } from '../ambient/Overview';

const mocks = vi.hoisted(() => ({ waypointCalls: [] as (string | undefined)[] }));

vi.mock('@kinvolk/headlamp-plugin/lib', () => ({
  K8s: { useSelectedClusters: () => ['a', 'b'], ResourceClasses: { Namespace: {} } },
}));
vi.mock('@kinvolk/headlamp-plugin/lib/CommonComponents', () => ({
  Link: ({ children }: { children: ReactNode }) => <>{children}</>,
  SectionHeader: ({ title }: { title: string }) => <h2>{title}</h2>,
  SectionBox: ({ children }: { children: ReactNode }) => <section>{children}</section>,
}));
vi.mock('../lib/useWaypoints', () => ({
  useWaypoints: (_gateways: unknown[], cluster?: string) => {
    mocks.waypointCalls.push(cluster);
    return { waypoints: [], undecided: [] };
  },
}));
vi.mock('../lib/useReadScope', () => ({
  useCoveredList: () => ({ query: Object.assign([[], null], { items: [] }), list: {} }),
}));
vi.mock('../lib/injection', () => ({ useSidecarInjectors: () => ({}) }));
// No control plane, which ends each section after its hooks have run.
vi.mock('../lib/detect', () => ({
  useMeshStatus: () => ({ gateways: [], istiod: [], managed: [], istiodWhere: 'none' }),
  useIstioCrds: () => ({ crds: new Map(), state: 'complete', pending: false }),
}));

describe('MeshOverview', () => {
  it("lists each cluster's GatewayClasses for its own section", () => {
    render(<MeshOverview />);
    expect(new Set(mocks.waypointCalls)).toEqual(new Set(['a', 'b']));
  });
});
