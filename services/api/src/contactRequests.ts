import type { OutboxEntry, Resident } from '@kopichat/store';

/**
 * A message held for human approval, showing who the senior asked for, the number it would go to,
 * and the words that would be sent. Nothing about the senior's health is included.
 */
export interface HeldContactRequest {
  id: string;
  residentId: string;
  residentName: string;
  /** The person the senior named, in their own words. */
  requestedFor: string;
  /** Spaced so it can be read back aloud against what the senior said. */
  number: string;
  body: string;
  requestedAt: string;
}

/** Singapore +65 numbers are read as two four-digit groups (`+65 9123 4567`). */
export function formatCallbackPhone(e164: string): string {
  const sg = /^\+65(\d{4})(\d{4})$/.exec(e164);
  if (sg) return `+65 ${sg[1]} ${sg[2]}`;
  return e164.replace(/(\d{4})(?=\d)/g, '$1 ');
}

export function formatHeldCallbacks(entries: OutboxEntry[], residents: Map<string, Resident>): HeldContactRequest[] {
  return entries
    .filter((e) => e.kind === 'contact_request' && residents.has(e.residentId))
    .map((e) => ({
      id: e.id,
      residentId: e.residentId,
      residentName: residents.get(e.residentId)!.name,
      requestedFor: e.requestedFor ?? 'Someone they named',
      number: formatCallbackPhone(e.address),
      body: e.body,
      requestedAt: e.createdAt,
    }))
    .sort((a, b) => a.requestedAt.localeCompare(b.requestedAt));
}
