import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readClusterId } from '../traffic/useTrafficData';

const { promQuery } = vi.hoisted(() => ({ promQuery: vi.fn() }));
vi.mock('../lib/prometheus', () => ({ promQuery, forgetPrometheus: vi.fn() }));

const answer = (id: string) => [{ metric: { source_cluster: id } }];

describe('readClusterId', () => {
  beforeEach(() => promQuery.mockReset());

  it('asks once for a cluster and keeps the ID found', async () => {
    promQuery.mockResolvedValue(answer('east'));
    const [a, b] = await Promise.all([readClusterId('a', '/p'), readClusterId('a', '/p')]);
    expect([a, b, await readClusterId('a', '/p')]).toEqual(['east', 'east', 'east']);
    expect(promQuery).toHaveBeenCalledTimes(1);
  });

  it('asks again after no ID or a failure', async () => {
    promQuery.mockResolvedValueOnce([]).mockRejectedValueOnce(new Error('down'));
    promQuery.mockResolvedValueOnce(answer('west'));
    expect(await readClusterId('b', '/p')).toBeNull();
    expect(await readClusterId('b', '/p')).toBeUndefined();
    expect(await readClusterId('b', '/p')).toBe('west');
    expect(promQuery).toHaveBeenCalledTimes(3);
  });

  it('keeps one ID per Prometheus of a cluster', async () => {
    promQuery.mockResolvedValue(answer('east'));
    await readClusterId('c', '/p');
    await readClusterId('c', '/q');
    expect(promQuery).toHaveBeenCalledTimes(2);
  });
});
