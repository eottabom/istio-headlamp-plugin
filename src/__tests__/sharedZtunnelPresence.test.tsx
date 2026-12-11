/**
 * The ztunnel presence is read once per cluster, by one host among the
 * components that need it, however many Pod rows are marked enrolled.
 */
import { act, render, screen } from '@testing-library/react';
import { memo, StrictMode, useEffect } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { resetSharedZtunnelPresence, useSharedZtunnelPresence } from '../lib/sharedZtunnelPresence';

// Each mounted probe counts once; renders do not.
const probe = vi.hoisted(() => ({
  live: new Map<string, number>(),
  answer: new Map<string, string>(),
}));
vi.mock('../lib/detect', () => ({
  useZtunnelPresence: (cluster?: string) => {
    const key = cluster ?? '';
    useEffect(() => {
      probe.live.set(key, (probe.live.get(key) ?? 0) + 1);
      return () => {
        probe.live.set(key, (probe.live.get(key) ?? 0) - 1);
      };
    }, [key]);
    return probe.answer.get(key) ?? 'checking';
  },
}));

const seen: string[] = [];
const renders = new Map<string, number>();

function Row({
  name,
  cluster,
  wanted = true,
}: {
  name: string;
  cluster: string;
  wanted?: boolean;
}) {
  const { presence, probe: read } = useSharedZtunnelPresence(cluster, wanted);
  seen.push(presence);
  renders.set(name, (renders.get(name) ?? 0) + 1);
  return (
    <div data-testid={name}>
      {read}
      {wanted ? presence : 'not asked'}
    </div>
  );
}

// A row Headlamp's table would not redraw itself: only the store can.
const StillRow = memo(function StillRow({ name }: { name: string }) {
  return <Row name={name} cluster="a" />;
});

const rows = (names: string[], cluster = 'a') => (
  <>
    {names.map(name => (
      <Row key={name} name={name} cluster={cluster} />
    ))}
  </>
);

describe('useSharedZtunnelPresence', () => {
  beforeEach(() => {
    resetSharedZtunnelPresence();
    probe.live.clear();
    probe.answer.clear();
    seen.length = 0;
    renders.clear();
  });

  it('reads once for many rows of one cluster', () => {
    probe.answer.set('a', 'missing');
    render(rows(['p1', 'p2', 'p3']));
    expect(probe.live.get('a')).toBe(1);
    for (const name of ['p1', 'p2', 'p3']) {
      expect(screen.getByTestId(name).textContent).toBe('missing');
    }
  });

  it('reads nothing for rows that do not ask', () => {
    render(<Row name="p1" cluster="a" wanted={false} />);
    expect(probe.live.get('a') ?? 0).toBe(0);
  });

  it('hands the read to another row when the host leaves, keeping the value', () => {
    probe.answer.set('a', 'found');
    const { rerender } = render(rows(['p1', 'p2']));
    seen.length = 0;
    rerender(rows(['p2']));
    expect(probe.live.get('a')).toBe(1);
    expect(screen.getByTestId('p2').textContent).toBe('found');
    expect(seen).not.toContain('checking');
  });

  it('follows a change the probe reads', () => {
    probe.answer.set('a', 'found');
    const { rerender } = render(rows(['p1', 'p2']));
    probe.answer.set('a', 'missing');
    rerender(rows(['p1', 'p2']));
    expect(screen.getByTestId('p2').textContent).toBe('missing');
  });

  it('keeps clusters apart', () => {
    probe.answer.set('a', 'found');
    probe.answer.set('b', 'missing');
    render(
      <>
        {rows(['p1', 'p2'], 'a')}
        {rows(['q1', 'q2'], 'b')}
      </>
    );
    expect(probe.live.get('a')).toBe(1);
    expect(probe.live.get('b')).toBe(1);
    expect(screen.getByTestId('p2').textContent).toBe('found');
    expect(screen.getByTestId('q2').textContent).toBe('missing');
  });

  it('runs one probe under StrictMode', () => {
    probe.answer.set('a', 'missing');
    render(<StrictMode>{rows(['p1', 'p2', 'p3'])}</StrictMode>);
    expect(probe.live.get('a')).toBe(1);
    expect(screen.getByTestId('p3').textContent).toBe('missing');
  });

  it('shows the last value at once when the rows come back', () => {
    probe.answer.set('a', 'missing');
    const first = render(rows(['p1', 'p2']));
    first.unmount();
    seen.length = 0;
    render(rows(['p1', 'p2']));
    expect(seen).not.toContain('checking');
  });

  // Once nothing reads it the cache can expire, and a verdict from before
  // must not stand in for a read still loading.
  it('shows checking when the rows come back to a read still loading', () => {
    probe.answer.set('a', 'missing');
    render(rows(['p1', 'p2'])).unmount();
    probe.answer.set('a', 'checking');
    const { rerender } = render(rows(['p1', 'p2']));
    expect(screen.getByTestId('p1').textContent).toBe('checking');
    probe.answer.set('a', 'found');
    rerender(rows(['p1', 'p2']));
    expect(screen.getByTestId('p2').textContent).toBe('found');
  });

  it('follows the read back to checking while rows stay', () => {
    probe.answer.set('a', 'missing');
    const { rerender } = render(rows(['p1', 'p2']));
    // The read scope changed, so the list is asked again.
    probe.answer.set('a', 'checking');
    rerender(rows(['p1', 'p2']));
    expect(screen.getByTestId('p2').textContent).toBe('checking');
  });

  // Many rows mounting must not redraw each other, or the shared read costs
  // more than the one it replaces.
  it('does not redraw a row when others join', () => {
    probe.answer.set('a', 'found');
    const names = (n: number) => Array.from({ length: n }, (_, i) => `p${i}`);
    const table = (n: number) => (
      <>
        {names(n).map(name => (
          <StillRow key={name} name={name} />
        ))}
      </>
    );
    const { rerender } = render(table(1));
    const settled = renders.get('p0');
    rerender(table(50));
    expect(renders.get('p0')).toBe(settled);
    expect(probe.live.get('a')).toBe(1);
  });

  it('stops reading once no row asks', () => {
    probe.answer.set('a', 'found');
    const { unmount } = render(rows(['p1', 'p2']));
    act(() => unmount());
    expect(probe.live.get('a')).toBe(0);
  });
});
