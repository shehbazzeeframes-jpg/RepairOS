import { describe, expect, it } from 'vitest';
import { ApiRequestError } from './api';
import { withNetworkRetry } from './money-attempt';

describe('withNetworkRetry', () => {
  it('retries network failures with the same call, then succeeds', async () => {
    let n = 0;
    const waits: number[] = [];
    const r = await withNetworkRetry(
      async () => {
        n += 1;
        if (n < 3) throw new ApiRequestError({ statusCode: 0, code: 'NETWORK_ERROR', message: 'offline' } as never);
        return 'ok';
      },
      [1, 2, 3],
      async (ms) => void waits.push(ms),
    );
    expect(r).toBe('ok');
    expect(waits).toEqual([1, 2]);
  });
  it('does not retry API errors', async () => {
    let n = 0;
    await expect(
      withNetworkRetry(async () => {
        n += 1;
        throw new ApiRequestError({ statusCode: 409, code: 'TOTALS_CHANGED', message: 'x' } as never);
      }, [1], async () => {}),
    ).rejects.toBeInstanceOf(ApiRequestError);
    expect(n).toBe(1);
  });
  it('gives up after the last delay', async () => {
    let n = 0;
    await expect(
      withNetworkRetry(async () => {
        n += 1;
        throw new ApiRequestError({ statusCode: 0, code: 'NETWORK_ERROR', message: 'x' } as never);
      }, [1, 1, 1], async () => {}),
    ).rejects.toBeInstanceOf(ApiRequestError);
    expect(n).toBe(4);
  });
});
