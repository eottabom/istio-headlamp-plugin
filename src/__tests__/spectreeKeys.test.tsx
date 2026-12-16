/**
 * Header, label and tag names are data: the spec views show them as written,
 * and the schema fields around them as readable labels.
 */
import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { InlineSpec } from '../components/common/InlineSpec';
import { itemPath, SpecTree } from '../components/common/SpecTree';

const tree = (value: unknown) => render(<SpecTree value={value} path={[]} collapseDepth={20} />);
const has = (text: string | RegExp) =>
  expect(screen.queryAllByText(text).length).toBeGreaterThan(0);
const hasNot = (text: string | RegExp) => expect(screen.queryAllByText(text)).toHaveLength(0);
const leaves = (container: HTMLElement) =>
  [...container.querySelectorAll('.MuiTypography-caption')].map(e => e.textContent);

afterEach(() => vi.restoreAllMocks());

describe('SpecTree', () => {
  it('keeps the header names of a VirtualService as written', () => {
    tree({
      http: [
        {
          match: [{ headers: { 'x-env': { exact: 'canary' } }, uri: { prefix: '/api/' } }],
          headers: { request: { set: { 'x-trace': 'on' }, remove: ['x-debug'] } },
        },
      ],
    });
    has(/^Headers › x-env$/);
    hasNot(/X env/);
    has('Exact');
    has(/Headers › Request/);
    has('x-trace');
    has('Remove');
  });

  // `env` is also the name of a variable map, drawn as chips.
  it('draws a header called env as a header, not as variables', () => {
    tree({
      http: [{ match: [{ headers: { env: { exact: 'prod' }, 'x-a': { prefix: 'b' } } }] }],
    });
    has('env');
    has('Exact');
    hasNot('exact=prod');
  });

  it('keeps the localities a DestinationRule distributes to', () => {
    tree({
      localityLbSetting: {
        distribute: [{ from: 'us/*', to: { 'eu-west': 20, 'us/zone1/*': 80 } }],
      },
    });
    has('eu-west');
    hasNot(/Eu west/);
  });

  it('keeps tag names, and formats the fields below them', () => {
    tree({
      tracing: [
        {
          customTags: {
            'my-tag': { environment: { name: 'POD_NAME', defaultValue: 'none' } },
            env: { literal: { value: 'dev' } },
          },
        },
      ],
    });
    has(/^my-tag › Environment$/);
    has('Default Value');
    has(/^env › Literal$/);
    hasNot(/Mytag|My tag/);
  });

  it('formats the fields of a list named like a data map', () => {
    tree({
      vmConfig: {
        env: [
          { name: 'A', value: 'b' },
          { name: 'C', valueFrom: 'HOST' },
        ],
      },
    });
    has('Name');
    has('Value From');
  });

  it('keeps port names of a map and formats the fields of a port list', () => {
    tree({
      ports: [
        { number: 80, name: 'http', protocol: 'HTTP' },
        { number: 443, name: 'https', protocol: 'HTTPS' },
      ],
      endpoints: [
        { address: '10.0.0.1', ports: { 'http-web': 8080 } },
        { address: '10.0.0.2', ports: { 'http-web': 8081 } },
      ],
    });
    has('Number');
    has('http-web');
    hasNot(/Http web/);
  });

  it('keeps a Gateway selector and formats a workload selector', () => {
    const { unmount } = tree({ selector: { istio: 'ingressgateway' } });
    has('istio');
    hasNot('Istio');
    unmount();
    tree({ selector: { matchLabels: { app: 'web' } } });
    has(/Match Labels/);
  });

  it('keeps every key of a WasmPlugin pluginConfig', () => {
    tree({ pluginConfig: { rateLimit: { maxTokens: 10, fillInterval: '1s' } } });
    has(/^Plugin Config › rateLimit$/);
    has('maxTokens');
    hasNot('Max Tokens');
  });

  it('does not fold a node when its heading is selected to copy', () => {
    tree({ http: [{ match: [{ headers: { 'x-env': { exact: 'canary' } } }] }] });
    const heading = screen.getAllByRole('button')[0];
    const open = heading.getAttribute('aria-expanded');
    const select = (anchorNode: Node) =>
      vi
        .spyOn(window, 'getSelection')
        .mockReturnValue({ isCollapsed: false, anchorNode } as unknown as Selection);
    select(heading);
    fireEvent.click(heading);
    expect(heading.getAttribute('aria-expanded')).toBe(open);
    // A selection somewhere else on the page does not hold the click.
    select(document.body);
    fireEvent.click(heading);
    expect(heading.getAttribute('aria-expanded')).not.toBe(open);
  });
});

describe('InlineSpec', () => {
  it('keeps custom tag names', () => {
    const { container } = render(
      <InlineSpec
        value={{
          'my-tag': { environment: { name: 'POD_NAME' } },
          env: { literal: { value: 'dev' } },
        }}
        path={['customTags']}
      />
    );
    expect(leaves(container)).toEqual(['my-tag.environment.name', 'env.literal.value']);
  });

  it('keeps source label keys of a route match', () => {
    const { container } = render(
      <InlineSpec value={[{ sourceLabels: { 'app-name': 'web' } }]} path={['match']} />
    );
    expect(leaves(container)).toEqual(['[0].sourcelabels.app-name']);
  });

  it('formats the fields of a list named like a data map', () => {
    const { container } = render(
      <InlineSpec value={{ env: [{ name: 'A', valueFrom: 'HOST' }] }} path={['vmConfig']} />
    );
    expect(leaves(container)).toEqual(['env[0].name', 'env[0].valuefrom']);
  });

  // describeHttpMatch keys what it cannot word by its full name.
  it('keeps the leftover header matches of a route match', () => {
    const { container } = render(
      <InlineSpec value={{ 'headers.x-env': { regex: '.*' } }} path={itemPath(['match'])} />
    );
    expect(leaves(container)).toEqual(['headers.x-env.regex']);
  });

  it('still formats schema fields', () => {
    const { container } = render(
      <InlineSpec
        value={{ outlierDetection: { consecutive5xxErrors: 5 } }}
        path={['trafficPolicy']}
      />
    );
    expect(leaves(container)).toEqual(['outlierdetection.consecutive5xxerrors']);
  });
});
