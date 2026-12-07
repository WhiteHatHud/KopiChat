import { isTargetAddressPermitted, type Organization } from '@kopichat/store';
import { HttpError } from './errors.js';

/**
 * How the app names a test destination in a form instead of its raw phone number:
 * the browser of a sandbox organization never holds real numbers, only destination ids and redacted forms.
 */
export const DESTINATION_PREFIX = 'dest:';

const PHONE_FIELDS = ['phone'] as const;
const FAMILY_PHONE_FIELDS = ['sms'] as const;

function resolveOne(org: Organization, value: unknown): unknown {
  if (typeof value !== 'string' || !value.startsWith(DESTINATION_PREFIX)) return value;
  const id = value.slice(DESTINATION_PREFIX.length);
  const phone = org.demo?.destinations.find((d) => d.id === id)?.phone;
  if (!phone) throw new HttpError(409, 'Choose one of the test phones registered for this demo organization.', 'destination_unknown');
  return phone;
}

/** Replaces chosen sandbox destination ids in a senior form with their registered test numbers before validation. */
export function expandSandboxDestinations(org: Organization, body: unknown): unknown {
  if (!org.demo || !body || typeof body !== 'object') return body;
  const out: Record<string, unknown> = { ...(body as Record<string, unknown>) };
  for (const f of PHONE_FIELDS) if (f in out) out[f] = resolveOne(org, out[f]);
  const family = out.family;
  if (family && typeof family === 'object') {
    const next: Record<string, unknown> = { ...(family as Record<string, unknown>) };
    for (const f of FAMILY_PHONE_FIELDS) if (f in next) next[f] = resolveOne(org, next[f]);
    out.family = next;
  }
  return out;
}

/**
 * A demo organization's seniors and next-of-kin contacts can only be given its registered test phones.
 */
export function verifySandboxNumbers(org: Organization, numbers: { phone?: string | undefined; familySms?: string | undefined }): void {
  if (!org.demo) return;
  for (const n of [numbers.phone, numbers.familySms]) {
    if (n !== undefined && !isTargetAddressPermitted(org, 'voice', n)) {
      throw new HttpError(409, 'This is a demo organization: only its registered test phones can be used.', 'destination_not_allowed');
    }
  }
}

/** What a demo organization's forms offer. Phone numbers are redacted on the way out like any other. */
export function presentSandboxDestinations(org: Organization) {
  return {
    demo: Boolean(org.demo),
    destinations: (org.demo?.destinations ?? []).map((d) => ({
      id: d.id,
      label: d.label,
      phone: d.phone ?? null,
      email: d.email ?? null,
    })),
  };
}
