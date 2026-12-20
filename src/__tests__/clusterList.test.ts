import { describe, expect, it } from 'vitest';
import { mergeClusterResults, reportedErrors } from '../lib/clusterList';

const answered = (...items: string[]) => ({ items, errors: [], pending: false });
const waiting = { items: null, errors: [], pending: true };

describe('mergeClusterResults', () => {
  it('is loading until a cluster reports', () => {
    expect(mergeClusterResults(['a'], {}).items).toBeNull();
  });

  it('shows rows while another cluster is still to answer', () => {
    expect(mergeClusterResults(['a', 'b'], { a: answered('x'), b: waiting }).items).toEqual(['x']);
  });

  it('waits for every cluster before saying there is none', () => {
    const partly = { items: [], errors: [], pending: true };
    expect(mergeClusterResults(['a', 'b'], { a: answered(), b: partly }).items).toBeNull();
    expect(mergeClusterResults(['a', 'b'], { a: answered(), b: answered() }).items).toEqual([]);
  });

  it('leaves out a cluster no longer selected', () => {
    const results = { a: answered('x'), b: answered('y') };
    expect(mergeClusterResults(['b'], results).items).toEqual(['y']);
  });
});

describe('reportedErrors', () => {
  it('drops a kind the cluster lacks and keeps a refusal', () => {
    expect(reportedErrors([{ status: 404 }, { status: 403 }])).toEqual([{ status: 403 }]);
    expect(reportedErrors(null)).toEqual([]);
  });
});
