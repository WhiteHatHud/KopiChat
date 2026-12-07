import { describe, expect, it } from 'vitest';
import { resolveQueueReturnPath } from '../src/queue';
import { formatPageTitle } from '../src/title';

describe('page titles', () => {
  it('names the screen before the product, and falls back to the product alone', () => {
    expect(formatPageTitle('Triage queue')).toBe('Triage queue · KopiChat');
    expect(formatPageTitle()).toBe('KopiChat');
    expect(formatPageTitle('')).toBe('KopiChat');
  });
});

describe('back to the queue', () => {
  it('returns to the queue with the filters it was left with', () => {
    expect(resolveQueueReturnPath({ queueSearch: 'urgency=urgent&rule=I5&q=knee' })).toBe('/staff?urgency=urgent&rule=I5&q=knee');
  });
  it('opens the plain queue for a pasted link or anything unexpected in history state', () => {
    expect(resolveQueueReturnPath(null)).toBe('/staff');
    expect(resolveQueueReturnPath(undefined)).toBe('/staff');
    expect(resolveQueueReturnPath({ queueSearch: '' })).toBe('/staff');
    expect(resolveQueueReturnPath({ queueSearch: 42 })).toBe('/staff');
  });
});
