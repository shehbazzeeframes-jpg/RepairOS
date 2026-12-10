import { describe, expect, it } from 'vitest';
import { searchCommitMode } from './use-url-search';

describe('search commit history mode (BUG-03 flake)', () => {
  it('pushes the first commit, waits while that push is in flight, then replaces', () => {
    expect(searchCommitMode(false, false)).toBe('push');
    // The first push is still rendering: a replace now would overwrite the list's own entry, a push would add a second one.
    expect(searchCommitMode(true, false)).toBe('wait');
    expect(searchCommitMode(true, true)).toBe('replace');
    expect(searchCommitMode(false, true)).toBe('push');
  });
});
