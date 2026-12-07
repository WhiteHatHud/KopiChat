import { describe, expect, it } from 'vitest';
import { resolvePostSignInPath, resolveRouteSection } from '../src/signin';

describe('who a sign-in page sends on and who sees the form', () => {
  it('sends a staff session on to the page it was heading for', () => {
    expect(resolvePostSignInPath('staff', 'staff', '/staff/cases/abc')).toBe('/staff/cases/abc');
    expect(resolvePostSignInPath('staff', 'staff')).toBe('/staff');
    expect(resolvePostSignInPath('staff', 'staff', '/family/residents/abc')).toBe('/staff');
  });

  it('shows the staff form to a family session instead of bouncing it to the family pages', () => {
    expect(resolvePostSignInPath('staff', 'family')).toBeNull();
    expect(resolvePostSignInPath('staff', 'family', '/staff/residents')).toBeNull();
  });

  it('shows the family form to a staff session', () => {
    expect(resolvePostSignInPath('family', 'staff')).toBeNull();
    expect(resolvePostSignInPath('family', 'family')).toBe('/family');
  });

  it('shows either form when nobody is signed in', () => {
    expect(resolvePostSignInPath('staff', null)).toBeNull();
    expect(resolvePostSignInPath('family', null)).toBeNull();
  });
});

describe('which session a page uses', () => {
  it('reads the section from the path, not from a lookalike prefix', () => {
    expect(resolveRouteSection('/staff')).toBe('staff');
    expect(resolveRouteSection('/staff/finish')).toBe('staff');
    expect(resolveRouteSection('/family/residents/abc')).toBe('family');
    expect(resolveRouteSection('/staffroom')).toBeNull();
    expect(resolveRouteSection('/privacy')).toBeNull();
    expect(resolveRouteSection('/')).toBeNull();
  });
});
