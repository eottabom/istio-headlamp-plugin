/**
 * A resource list over several clusters. Headlamp's list is a stand-in that
 * answers per cluster: `bare` lacks the kind, `locked` refuses it.
 */
import { render, screen } from '@testing-library/react';
import { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GenericList } from '../components/common/GenericList';

const mocks = vi.hoisted(() => ({
  clusters: [] as string[],
  listed: [] as unknown[],
  table: {} as any,
  version: '1',
}));

const rule = (cluster: string, version = mocks.version) => ({
  metadata: { uid: `${cluster}-rule`, name: 'rule', resourceVersion: version },
  cluster,
});

const RULES = {
  kind: 'DestinationRule',
  isNamespaced: true,
  apiName: 'destinationrules',
  apiVersion: ['networking.istio.io/v1', 'networking.istio.io/v1beta1'],
  useList: (options: { cluster: string; namespace: string[] }) => {
    mocks.listed.push(options);
    const failed = { bare: 404, locked: 403 }[options.cluster];
    const error = failed ? { status: failed, cluster: options.cluster, message: 'no' } : null;
    const items = options.cluster === 'slow' ? null : failed ? [] : [rule(options.cluster)];
    // New arrays on every call, as a list that failed hands back.
    return {
      items: items && [...items],
      error,
      errors: error ? [error] : [],
      clusterResults: failed || !items ? {} : { [options.cluster]: { isLoading: false } },
    };
  },
};

vi.mock('@kinvolk/headlamp-plugin/lib', () => ({
  K8s: { useSelectedClusters: () => mocks.clusters },
}));
vi.mock('@kinvolk/headlamp-plugin/lib/CommonComponents', () => ({
  CreateResourceButton: () => null,
  ResourceListView: (props: { children: ReactNode }) => {
    mocks.table = props;
    return <>{props.children}</>;
  },
}));
vi.mock('react-redux', () => ({
  useSelector: (select: (s: unknown) => unknown) => select({ filter: { namespaces: NAMESPACES } }),
}));
const NAMESPACES = vi.hoisted(() => new Set(['shop']));
vi.mock('../lib/detect', () => ({
  useIstioCrds: () => ({ crds: new Map(), state: 'partial' }),
  isCrdInstalled: () => false,
}));
vi.mock('../lib/allowedNamespaces', () => ({ getAllowedNamespaces: () => [] }));

const show = (...clusters: string[]) => {
  mocks.clusters = clusters;
  render(<GenericList title="Destination Rules" resourceClass={RULES} description="About." />);
  return mocks.table;
};

beforeEach(() => {
  mocks.listed = [];
  mocks.version = '1';
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => undefined });
});

describe('a list over several clusters', () => {
  it('lists each on its own, so one without the kind first hides nothing', () => {
    const table = show('bare', 'mesh');
    expect(table.data).toEqual([rule('mesh')]);
    expect(table.errors).toEqual([]);
    expect(table.resourceClass).toBeUndefined();
    expect(mocks.listed).toContainEqual({ cluster: 'mesh', namespace: ['shop'] });
    expect(screen.getByText('About.')).toBeTruthy();
  });

  it('merges the rows, and reports a cluster that refused', () => {
    const table = show('mesh', 'other', 'locked');
    expect(table.data).toEqual([rule('mesh'), rule('other')]);
    expect(table.errors).toEqual([{ status: 403, cluster: 'locked', message: 'no' }]);
  });

  it('shows rows while a cluster has yet to answer, and is loading with none', () => {
    expect(show('mesh', 'slow').data).toEqual([rule('mesh')]);
    expect(show('bare', 'slow').data).toBeNull();
  });

  it('follows a changed row and a deselected cluster', () => {
    mocks.clusters = ['mesh', 'other'];
    const list = () => <GenericList title="Destination Rules" resourceClass={RULES} />;
    const { rerender } = render(list());
    mocks.version = '2';
    rerender(list());
    expect(mocks.table.data).toEqual([rule('mesh'), rule('other')]);
    mocks.clusters = ['other', 'bare'];
    rerender(list());
    expect(mocks.table.data).toEqual([rule('other')]);
  });

  it('says which cluster each row is from', () => {
    expect(show('mesh', 'other').columns).toEqual(['name', 'namespace', 'cluster', 'age']);
  });

  it('leaves a single cluster to Headlamp', () => {
    expect(show('mesh').resourceClass).toBe(RULES);
  });
});
