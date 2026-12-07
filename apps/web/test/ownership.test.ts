import { describe, expect, it } from 'vitest';
import { formatCoordinatorName, resolveSeniorOwnership } from '../src/ownership';

const owner = { uid: 'staff-1', email: 'priya@example.org', since: '2026-10-01T00:00:00.000Z' };

describe('resolveSeniorOwnership', () => {
  it('tells mine, someone else’s and nobody’s apart', () => {
    expect(resolveSeniorOwnership({ owner }, 'staff-1')).toBe('mine');
    expect(resolveSeniorOwnership({ owner }, 'staff-2')).toBe('theirs');
    expect(resolveSeniorOwnership({}, 'staff-1')).toBe('unassigned');
  });

  it('never treats a signed-out viewer as the owner', () => {
    expect(resolveSeniorOwnership({ owner }, undefined)).toBe('theirs');
  });
});

describe('formatCoordinatorName', () => {
  it('prefers the name, then the email', () => {
    expect(formatCoordinatorName({ ...owner, name: 'Priya Nair' })).toBe('Priya Nair');
    expect(formatCoordinatorName(owner)).toBe('priya@example.org');
    expect(formatCoordinatorName({ uid: 'x', since: owner.since })).toBe('Another member of staff');
  });
});
