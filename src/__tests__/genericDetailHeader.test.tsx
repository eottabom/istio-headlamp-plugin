/**
 * Headlamp's header table shows every row it is given, so an optional field
 * left unset would show as a label with no value.
 */
import { render } from '@testing-library/react';
import { ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { GenericDetail } from '../components/common/GenericDetail';
import { nameValueRows, Row, SpecSection } from '../components/common/SpecSection';
import { destinationRuleHeaderInfo } from '../components/detail/DestinationRuleDetail';
import { telemetryHeaderInfo, wasmPluginHeaderInfo } from '../components/detail/MiscDetail';

const grid = vi.hoisted(() => ({
  extraInfo: undefined as undefined | ((item: unknown) => any[]),
  tableRows: undefined as undefined | any[],
}));

vi.mock('@kinvolk/headlamp-plugin/lib', () => ({ Utils: { getCluster: () => 'a' } }));
vi.mock('@kinvolk/headlamp-plugin/lib/CommonComponents', () => ({
  DetailsGrid: (props: { extraInfo: (item: unknown) => any[] }) => {
    grid.extraInfo = props.extraInfo;
    return null;
  },
  Link: () => null,
  NameValueTable: ({ rows }: { rows: any[] }) => {
    grid.tableRows = rows;
    return null;
  },
  SectionBox: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
vi.mock('react-router-dom', () => ({ useParams: () => ({ name: 'p', namespace: 'shop' }) }));
vi.mock('../lib/meshConfig', () => ({ useMeshConfig: () => ({}) }));
vi.mock('../components/common/Badges', () => ({ AppliesTo: () => null, EnumChip: () => null }));
vi.mock('../components/common/FullSpec', () => ({ FullSpec: () => null }));
// The header builders take plain objects here; the classes need Headlamp.
vi.mock('../resources/base', () => ({ describeExportTo: () => 'All namespaces (default)' }));
vi.mock('../resources/networking', () => ({}));
vi.mock('../resources/extensions', () => ({}));
vi.mock('../resources/telemetry', () => ({}));

const headerOf = (rows: Row[]) => {
  render(<GenericDetail resourceClass={{}} headerInfo={() => rows} />);
  return grid.extraInfo?.({}) ?? [];
};
const names = (rows: { name: unknown }[]) => rows.map(r => r.name);

describe('the detail header', () => {
  it('leaves out empty rows unless they ask to stay', () => {
    const rows: Row[] = [
      { name: 'URL', value: 'oci://example/plugin:1', hideIfEmpty: false },
      { name: 'Hosts', value: undefined, hideIfEmpty: false },
      { name: 'Priority', value: undefined },
      { name: 'Type', value: '' },
      { name: 'Pull policy', value: null },
      { name: 'Subsets', value: [] },
      { name: 'Load balancer', value: 'ROUND_ROBIN' },
    ];
    expect(headerOf(rows)).toEqual([
      { name: 'URL', value: 'oci://example/plugin:1' },
      { name: 'Hosts', value: undefined },
      { name: 'Load balancer', value: 'ROUND_ROBIN' },
    ]);
  });

  it('shows nothing before the resource loads', () => {
    headerOf([{ name: 'URL', value: 'x' }]);
    expect(grid.extraInfo?.(null)).toEqual([]);
  });

  it('drops the unset fields of a WasmPlugin', () => {
    const plugin = { spec: { url: 'oci://example/plugin:1' }, phase: 'UNSPECIFIED_PHASE' };
    expect(names(headerOf(wasmPluginHeaderInfo(plugin as any)))).toEqual(['URL', 'Phase']);
  });

  it('keeps a WasmPlugin priority of 0', () => {
    const plugin = { spec: { url: 'oci://x', priority: 0 }, phase: 'AUTHN' };
    expect(names(headerOf(wasmPluginHeaderInfo(plugin as any)))).toContain('Priority');
  });

  it('drops a Telemetry trace sampling left to the mesh default', () => {
    const telemetry = { signals: ['Tracing'], samplingPercentage: undefined };
    expect(names(headerOf(telemetryHeaderInfo(telemetry as any)))).toEqual(['Configures']);
  });

  it('keeps every DestinationRule row that must stay, with a value', () => {
    const rule = { host: undefined, metadata: { namespace: 'shop' }, subsetNames: [], spec: {} };
    const rows = headerOf(destinationRuleHeaderInfo(rule as any));
    expect(names(rows)).toEqual(['Host', 'Upstream TLS', 'Export to']);
    expect(rows.every(r => r.value !== undefined)).toBe(true);
  });

  it('shows the same rows as a spec section', () => {
    const rows: Row[] = [
      { name: 'Kept', value: undefined, hideIfEmpty: false },
      { name: 'Dropped', value: '' },
      { name: 'Set', value: 'x' },
    ];
    render(<SpecSection title="Spec" rows={rows} />);
    expect(headerOf(rows)).toEqual(grid.tableRows);
    expect(nameValueRows(undefined)).toEqual([]);
  });
});
