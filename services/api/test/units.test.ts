import { describe, expect, it } from 'vitest';
import { buildCallerIdentity, canonicalizeEmail, canonicalizePhone, extractNokContacts } from '../src/auth.js';
import { applyCaseReviewUpdate } from '../src/caseUpdate.js';
import {
  registerNokPushToken,
  syncCoordinatorContact,
  takeSeniorOwnership,
  unassignSeniorOwner,
  updateSeniorProfile,
} from '../src/residents.js';
import { MAX_PHOTO_LENGTH, profilePatchSchema, residentPatchSchema } from '../src/schemas.js';
import { idGen, makeResident, NOW, storedCase } from './helpers.js';

describe('auth helpers', () => {
  it('normalizes phones and emails', () => {
    expect(canonicalizePhone(' +65 9100-0002 ')).toBe('+6591000002');
    expect(canonicalizePhone('9100 0002')).toBe('91000002');
    expect(canonicalizeEmail(' Alice@Example.ORG ')).toBe('alice@example.org');
  });

  it('accepts Singapore +65 and local 8-digit numbers and rejects ones without a country code', () => {
    const sms = (v: string) => profilePatchSchema.safeParse({ name: 'Wei Ling', phone: v, sms: v });
    const fullWidth = (s: string) => s.replace(/[+0-9]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 0xfee0));
    for (const typed of ['+65 9100-0002', fullWidth('+6591000002'), '9100-0002', fullWidth('9100 0002')]) {
      expect(sms(typed).data?.sms).toBe('+6591000002');
    }
    expect(sms('6100-0000').data?.phone).toBe('+6561000000');
    expect(sms('8123 4567').data?.phone).toBe('+6581234567');
    for (const bad of ['12345678', '9000000002', '0000000002', '+65', 'abc']) expect(sms(bad).success).toBe(false);
  });

  it('maps tokens to identities, with sign-in time in milliseconds and the email normalized', () => {
    expect(buildCallerIdentity({ uid: 'a', email: ' A@X.org ', emailVerified: true, name: 'Ann', authTime: 1_790_000_000 })).toEqual({
      uid: 'a',
      email: 'a@x.org',
      emailVerified: true,
      name: 'Ann',
      authTime: 1_790_000_000_000,
    });
    expect(buildCallerIdentity({ uid: 'b' })).toEqual({ uid: 'b', emailVerified: false });
  });

  it('counts only a verified email, and any phone number, as a next-of-kin contact', () => {
    expect(extractNokContacts(buildCallerIdentity({ uid: 'b', phoneNumber: '+6591000002', email: 'A@x.org', emailVerified: true }))).toEqual([
      '+6591000002',
      'a@x.org',
    ]);
    expect(extractNokContacts(buildCallerIdentity({ uid: 'c', email: 'a@x.org', emailVerified: false }))).toEqual([]);
    expect(extractNokContacts(buildCallerIdentity({ uid: 'd' }))).toEqual([]);
  });
});

describe('applyCaseReviewUpdate', () => {
  const staff = { uid: 'u', email: 'staff@example.org' };

  it('records nothing when values are unchanged', () => {
    const c = storedCase();
    const m = applyCaseReviewUpdate(c, { status: 'open', urgency: 'watch', scoreOffset: 0, reason: 'same' }, staff, NOW, idGen());
    expect(m.events).toEqual([]);
    expect(m.case.updatedAt).toBe(c.updatedAt);
  });

  it('lets staff lower an emergency, keeping the automatic value in the event', () => {
    const m = applyCaseReviewUpdate(storedCase({ autoUrgency: 'emergency' }), { urgency: 'action', reason: 'False alarm' }, staff, NOW, idGen());
    expect(m.case.staffUrgency).toBe('action');
    expect(m.events[0]).toMatchObject({ type: 'urgency_changed', from: 'emergency', to: 'action', autoUrgency: 'emergency', reason: 'False alarm' });
  });

  it('reopening a closed case clears the outcome and previous assignment', () => {
    const assignment = { uid: staff.uid, name: staff.email, claimedAt: '2026-10-01T02:00:00.000Z' };
    const closed = storedCase({ status: 'closed', closedAt: NOW.toISOString(), outcome: { anomalyConfirmed: true }, assignment });
    const m = applyCaseReviewUpdate(closed, { status: 'open' }, staff, NOW, idGen());
    expect(m.case.status).toBe('open');
    expect(m.case.closedAt).toBeUndefined();
    expect(m.case.outcome).toBeUndefined();
    expect(m.case.assignment).toBeUndefined();
    expect(m.events[0]).toMatchObject({ type: 'status_changed', from: 'closed', to: 'open' });
  });

  it('does not mutate the input', () => {
    const c = storedCase();
    applyCaseReviewUpdate(c, { status: 'in_progress' }, staff, NOW, idGen());
    expect(c.status).toBe('open');
    expect(c.assignment).toBeUndefined();
  });
});

describe('resident helpers', () => {
  it('keeps push tokens when the family contact is unchanged, drops them when it changes', () => {
    const r = registerNokPushToken(makeResident('r'), 'token-1');
    const family = { name: 'Alice Lim', sms: '+6591000002', email: 'alice@example.org' };
    expect(updateSeniorProfile(r, { family }, NOW).family?.pushTokens).toEqual(['token-1']);
    expect(updateSeniorProfile(r, { family: { name: 'New', sms: '+6593333333' } }, NOW).family?.pushTokens).toEqual([]);
  });

  it('puts whoever takes a senior on in charge, with their account numbers', () => {
    const faizal = { uid: 'staff-2', email: 'faizal@example.org', name: 'Faizal', phone: '+6561111111', sms: '+6591111111' };
    const r = takeSeniorOwnership(makeResident('r'), faizal, NOW);
    expect(r.owner?.uid).toBe('staff-2');
    expect(r.staff).toEqual({
      uid: 'staff-2',
      name: 'Faizal',
      phone: '+6561111111',
      voice: '+6561111111',
      sms: '+6591111111',
      email: 'faizal@example.org',
    });
  });

  it('keeps alerts going to the staff member who was in charge after they hand a senior over', () => {
    const r = unassignSeniorOwner(makeResident('r'), NOW);
    expect(r.owner).toBeUndefined();
    expect(r.staff.uid).toBe('staff-1');
  });

  it('refreshes the contact from its account, and replaces a typed-in one only for its owner', () => {
    const weiLing = { uid: 'staff-1', email: 'staff@example.org', name: 'Wei Ling', phone: '+6562222222' };
    const r = makeResident('r');
    expect(syncCoordinatorContact(r, weiLing, NOW).staff.phone).toBe('+6562222222');
    expect(syncCoordinatorContact(r, { ...weiLing, uid: 'staff-2' }, NOW)).toBe(r);
    const { uid: _uid, ...typed } = r.staff;
    const legacy = { ...r, staff: { ...typed, name: 'Front desk' } };
    expect(syncCoordinatorContact(legacy, weiLing, NOW).staff).toMatchObject({ uid: 'staff-1', name: 'Wei Ling' });
    expect(syncCoordinatorContact({ ...legacy, owner: undefined }, weiLing, NOW).staff.name).toBe('Front desk');
  });

  it('sets the portrait, keeps it when not sent, and clears it with null', () => {
    const set = updateSeniorProfile(makeResident('r'), { portrait: 'grandmother-2' }, NOW);
    expect(set.portrait).toBe('grandmother-2');
    expect(updateSeniorProfile(set, { preferredName: 'Auntie Lan' }, NOW).portrait).toBe('grandmother-2');
    expect('portrait' in updateSeniorProfile(set, { portrait: null }, NOW)).toBe(false);
  });

  it('accepts an uploaded photo as the portrait, but only a real JPEG, PNG or WebP under the size limit', () => {
    const jpeg = `data:image/jpeg;base64,${Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10]).toString('base64')}`;
    const png = `data:image/png;base64,${Buffer.from('\x89PNG\r\n\x1a\n', 'latin1').toString('base64')}`;
    const webp = `data:image/webp;base64,${Buffer.from('RIFF\0\0\0\0WEBPVP8 ', 'latin1').toString('base64')}`;
    const portrait = (value: unknown) => residentPatchSchema.safeParse({ portrait: value }).success;
    expect([jpeg, png, webp, 'grandfather-3'].map(portrait)).toEqual([true, true, true, true]);
    expect(portrait(`data:image/png;base64,${jpeg.split(',')[1]}`)).toBe(false);
    expect(portrait(`data:image/svg+xml;base64,${Buffer.from('<svg/>').toString('base64')}`)).toBe(false);
    expect(portrait(`data:text/html;base64,${Buffer.from('<p>').toString('base64')}`)).toBe(false);
    expect(portrait(jpeg + 'A'.repeat(MAX_PHOTO_LENGTH))).toBe(false);
  });

  it('caps and de-duplicates push tokens; ignores seniors without family', () => {
    let r = makeResident('r');
    for (let i = 0; i < 12; i++) r = registerNokPushToken(r, `t${i}`);
    r = registerNokPushToken(r, 't5');
    expect(r.family?.pushTokens).toHaveLength(10);
    expect(r.family?.pushTokens?.at(-1)).toBe('t5');
    const noFamily = makeResident('n', { family: undefined });
    expect(registerNokPushToken(noFamily, 't')).toBe(noFamily);
  });
});
