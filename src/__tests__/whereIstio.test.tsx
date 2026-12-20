/**
 * Where the Istio sections on Headlamp's own pages appear: only on a cluster
 * whose API discovery lists an Istio group.
 */
import { render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  NamespaceIstioSection,
  PodIstioSection,
  ServiceIstioSection,
} from '../integration/detailsSections';
import { WhereIstio } from '../integration/whereIstio';

const mocks = vi.hoisted(() => ({ request: vi.fn() }));

vi.mock('@kinvolk/headlamp-plugin/lib', () => ({
  ApiProxy: { clusterRequest: mocks.request },
  K8s: { ResourceClasses: {} },
}));
vi.mock('@kinvolk/headlamp-plugin/lib/CommonComponents', () => ({}));
vi.mock('@kinvolk/headlamp-plugin/lib/k8s/cluster', () => ({ KubeObject: class {} }));
vi.mock('../resources/base', () => ({ IstioObject: class {} }));
vi.mock('../resources/networking', () => ({
  DestinationRule: {},
  ServiceEntry: {},
  VirtualService: {},
}));
vi.mock('../resources/security', () => ({ AuthorizationPolicy: {}, PeerAuthentication: {} }));
vi.mock('../lib/detect', () => ({}));
vi.mock('../lib/useReadScope', () => ({}));
vi.mock('../lib/injection', () => ({}));
vi.mock('../lib/meshConfig', () => ({}));
vi.mock('../lib/sharedZtunnelPresence', () => ({}));
vi.mock('../components/common/Badges', () => ({}));
vi.mock('../components/detail/Table', () => ({}));

const groups = (...names: string[]) => ({ groups: names.map(name => ({ name })) });
const section = (cluster = 'c') => <WhereIstio cluster={cluster}>section</WhereIstio>;
/** Lets the answered request reach the component. */
const settled = () => new Promise(resolve => setTimeout(resolve));

beforeEach(() => {
  mocks.request.mockReset();
});

describe('WhereIstio', () => {
  it('shows the section where discovery lists an Istio group', async () => {
    mocks.request.mockResolvedValue(groups('apps', 'networking.istio.io'));
    render(section());
    expect(await screen.findByText('section')).toBeTruthy();
    expect(mocks.request).toHaveBeenCalledWith('/apis', { cluster: 'c' });
  });

  it('shows nothing where it lists none, lookalikes included', async () => {
    mocks.request.mockResolvedValue(groups('apps', 'gateway.networking.k8s.io', 'notistio.io'));
    render(section());
    await settled();
    expect(screen.queryByText('section')).toBeNull();
  });

  it('shows the section where discovery fails, to report what cannot be read', async () => {
    mocks.request.mockRejectedValue(new Error('unreachable'));
    render(section());
    expect(await screen.findByText('section')).toBeTruthy();
  });

  it('shows the section where the discovery answer cannot be parsed', async () => {
    mocks.request.mockResolvedValue({ groups: [null] });
    render(section());
    expect(await screen.findByText('section')).toBeTruthy();
  });

  it("does not carry one cluster's answer over to the next", async () => {
    mocks.request.mockResolvedValueOnce(groups('security.istio.io'));
    mocks.request.mockReturnValueOnce(new Promise(() => undefined));
    const { rerender } = render(section('mesh'));
    await screen.findByText('section');
    rerender(section('bare'));
    await waitFor(() => expect(screen.queryByText('section')).toBeNull());
  });

  // The mocks above give the sections nothing to read with, so one that ran
  // any of its own hooks on a cluster without Istio would throw here.
  it.each([
    ['Service', ServiceIstioSection],
    ['Pod', PodIstioSection],
    ['Namespace', NamespaceIstioSection],
  ])('starts nothing of the %s section on a cluster without Istio', async (_kind, Section) => {
    mocks.request.mockResolvedValue(groups('apps'));
    const resource = { cluster: 'c', metadata: { name: 'web', namespace: 'default' } };
    const { container } = render(<Section resource={resource as any} />);
    await settled();
    expect(container.innerHTML).toBe('');
  });
});
