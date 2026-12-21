/**
 * The hook wiring over readScope.ts: which clusters a list is judged over,
 * what a view with no cluster name assumes, and where the settings are read.
 * Headlamp's selected clusters and allowed namespaces are stand-ins here.
 */
import { renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { settingsKey } from '../lib/readScope';
import { sameList, useCoveredList, useReadScope } from '../lib/useReadScope';

const headlamp = vi.hoisted(() => ({
  clusters: ['a'] as string[],
  allowed: {} as Record<string, string[]>,
}));

vi.mock('@kinvolk/headlamp-plugin/lib', () => ({
  K8s: { useSelectedClusters: () => headlamp.clusters },
}));
vi.mock('../lib/allowedNamespaces', () => ({
  getAllowedNamespaces: (cluster: string) => headlamp.allowed[cluster] ?? [],
}));

/** A resource class whose `useList` answers `answer`. */
const kind = (answer: unknown) => ({
  kind: 'Pod',
  isNamespaced: true,
  useList: vi.fn(() => answer),
});

// The test environment's localStorage is a stub; a plain map stands in.
const stored = new Map<string, string>();
beforeEach(() => {
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value),
  });
});

afterEach(() => {
  headlamp.clusters = ['a'];
  headlamp.allowed = {};
  stored.clear();
  vi.unstubAllGlobals();
});

describe('useCoveredList', () => {
  // b answered; a is limited to shop, so a cluster-wide list waits for it.
  const answeredByB = { items: [], clusterResults: { b: {} } };

  it('judges the list over the cluster it was asked of', () => {
    headlamp.clusters = ['a', 'b'];
    headlamp.allowed = { a: ['shop'] };
    const pods = kind(answeredByB);
    const { result } = renderHook(() => useCoveredList(pods as any, { cluster: 'b' }));
    expect(pods.useList).toHaveBeenCalledWith({ cluster: 'b' });
    expect(result.current.list).toMatchObject({ state: 'complete', limited: false });
  });

  it('judges it over every selected cluster without one', () => {
    headlamp.clusters = ['a', 'b'];
    headlamp.allowed = { a: ['shop'] };
    const { result } = renderHook(() => useCoveredList(kind(answeredByB) as any));
    expect(result.current.list).toMatchObject({ state: 'loading', pending: true });
  });

  it('derives what the list needs from the namespaces it asks for', () => {
    headlamp.allowed = { a: ['shop'] };
    const answered = { items: [], clusterResults: { a: {} } };
    const inShop = renderHook(() => useCoveredList(kind(answered) as any, { namespace: 'shop' }));
    expect(inShop.result.current.list.state).toBe('complete');
    const everywhere = renderHook(() => useCoveredList(kind(answered) as any));
    expect(everywhere.result.current.list).toMatchObject({ state: 'partial', limited: true });
  });
});

// Headlamp builds a new result, and a new errors array, on every render,
// while the items and the other fields keep their identity: TanStack's
// combine keeps an equal clusterResults as it was (replaceEqualDeep).
describe('useCoveredList result identity', () => {
  const items = [{}];
  const clusterResults = { a: {} };
  const answer = () => ({ items, errors: [], isLoading: false, clusterResults });

  it('keeps the result while Headlamp answers the same', () => {
    const pods = { ...kind(null), useList: vi.fn(answer) };
    const { result, rerender } = renderHook(() => useCoveredList(pods as any));
    const first = result.current.query;
    rerender();
    expect(pods.useList).toHaveBeenCalledTimes(2);
    expect(result.current.query).toBe(first);
  });

  it('takes the new result once the items change', () => {
    let current = answer();
    const pods = { ...kind(null), useList: vi.fn(() => current) };
    const { result, rerender } = renderHook(() => useCoveredList(pods as any));
    current = { ...answer(), items: [{}] };
    rerender();
    expect(result.current.query).toBe(current);
  });

  it('compares the fields and the elements of array fields', () => {
    const error = new Error('denied');
    expect(
      sameList({ errors: [error], isLoading: false }, { errors: [error], isLoading: false })
    ).toBe(true);
    expect(sameList({ errors: [error] }, { errors: [new Error('denied')] })).toBe(false);
    expect(sameList({ isLoading: true }, { isLoading: false })).toBe(false);
    expect(sameList({ items: null }, { items: [] })).toBe(false);
    expect(sameList({ items: [] }, {})).toBe(false);
  });

  // While an endpoint fails Headlamp's items field is [], but destructuring
  // still gives the list last read.
  it('compares what destructuring gives too', () => {
    const result = (read: unknown[]) => ({
      items: [],
      *[Symbol.iterator]() {
        yield read;
        yield null;
      },
    });
    const read = [{}];
    expect(sameList(result(read), result(read))).toBe(true);
    expect(sameList(result(read), result([{}]))).toBe(false);
  });
});

describe('useReadScope', () => {
  it('assumes the strictest limit for a view in no named cluster', () => {
    headlamp.clusters = ['a', 'b'];
    headlamp.allowed = { a: ['shop', 'web'], b: ['web'] };
    const { result } = renderHook(() => useReadScope());
    expect(result.current.limitFor()).toEqual({ limited: true, allowed: ['web'] });
    expect(result.current.limitFor('a')).toEqual({ limited: true, allowed: ['shop', 'web'] });
  });

  it("takes the one selected cluster's limit for a view in no named cluster", () => {
    headlamp.allowed = { a: ['shop'] };
    const { result } = renderHook(() => useReadScope());
    expect(result.current.limitFor()).toEqual({ limited: true, allowed: ['shop'] });
  });

  // Headlamp's helper gives no namespace for a selector it has not resolved.
  it('reads a label selector from the stored cluster settings', () => {
    localStorage.setItem(settingsKey('a'), JSON.stringify({ allowedNamespacesSelector: 'team=x' }));
    const { result } = renderHook(() => useReadScope());
    expect(result.current.limitFor('a')).toEqual({ limited: true, allowed: [] });
  });

  it('keeps its identity while the settings stay the same', () => {
    const { result, rerender } = renderHook(() => useReadScope());
    const first = result.current;
    rerender();
    expect(result.current).toBe(first);
  });
});
