import { describe, it, expect } from 'vitest';
import { formatSize, formatDate } from '../commands/models.js';

const DAY = 1000 * 60 * 60 * 24;
const MB = 1024 * 1024;
const NOW = new Date('2026-10-02T12:00:00Z');

describe('the list of cogitator models', () => {
  it.each([
    [512 * MB, '512 MB'],
    [1024 * MB, '1.0 GB'],
    [1536 * MB, '1.5 GB'],
  ])('shows the size %i as %s', (bytes, shown) => {
    expect(formatSize(bytes)).toBe(shown);
  });

  it.each([
    [-3, 'today'],
    [0, 'today'],
    [1, 'yesterday'],
    [6, '6 days ago'],
    [7, '1 week ago'],
    [29, '4 weeks ago'],
    [30, '1 month ago'],
    [364, '12 months ago'],
    [365, '1 year ago'],
    [800, '2 years ago'],
  ])('shows a model changed %i days ago as %s', (days, shown) => {
    expect(formatDate(new Date(NOW.getTime() - days * DAY).toISOString(), NOW)).toBe(shown);
  });

  it('says when it does not know the date', () => {
    expect(formatDate('not-a-date', NOW)).toBe('unknown');
  });
});
