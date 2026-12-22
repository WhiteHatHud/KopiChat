// Destination guard for the test-phases scripts (plan section 8.2). Pure: it reads no environment,
// no file and no credential, and has no side effect at import.
//
// The list it checks is self-attested (it comes from the same gitignored file as TEST_CALL_TO), so it
// catches a typo or a stale number, not a deliberate choice. Registration and consent still need the
// owner's verification (provider plan G3, G4; ADR 0005).

const E164 = /^\+[1-9]\d{6,14}$/;

export class DestinationGuardError extends Error {
  /** @param {string} code @param {string} message */
  constructor(code, message) {
    super(message);
    this.name = 'DestinationGuardError';
    this.code = code;
  }
}

/**
 * Comma-separated E.164 numbers. A missing, empty, whitespace or malformed list is an error: the
 * guard never falls back to "allow".
 * @param {unknown} raw
 * @returns {string[]}
 */
export function parseAllowlist(raw) {
  if (typeof raw !== 'string') throw new DestinationGuardError('allowlist_missing', 'TEST_DESTINATION_ALLOWLIST is not set');
  if (raw.trim() === '') throw new DestinationGuardError('allowlist_missing', 'TEST_DESTINATION_ALLOWLIST is empty');
  const entries = raw.split(',').map((e) => e.trim());
  for (const e of entries) {
    if (!E164.test(e)) throw new DestinationGuardError('allowlist_malformed', 'TEST_DESTINATION_ALLOWLIST must be comma-separated E.164 numbers');
  }
  return entries;
}

/** @param {unknown} allowlist */
function normalize(allowlist) {
  if (Array.isArray(allowlist)) {
    if (allowlist.length === 0) throw new DestinationGuardError('allowlist_missing', 'the destination allowlist is empty');
    const out = [];
    // An index loop, not `map`: `map` skips the holes of a sparse array, so `[valid, <hole>]` would pass.
    for (let i = 0; i < allowlist.length; i++) {
      const e = allowlist[i];
      const entry = typeof e === 'string' ? e.trim() : '';
      if (!(i in allowlist) || !E164.test(entry)) throw new DestinationGuardError('allowlist_malformed', 'the destination allowlist must hold E.164 numbers');
      out.push(entry);
    }
    return out;
  }
  return parseAllowlist(allowlist);
}

/**
 * Checks `to` against the list and only then calls `dial` with the checked destination, so the
 * number that was checked is by construction the one handed to the provider call. Refusals throw
 * before `dial` runs. Messages never carry a number.
 * @template T
 * @param {unknown} to
 * @param {unknown} allowlist
 * @param {(checkedTo: string) => T | Promise<T>} dial
 * @returns {Promise<T>}
 */
export async function guardedDial(to, allowlist, dial) {
  const list = normalize(allowlist);
  if (typeof to !== 'string' || !E164.test(to)) throw new DestinationGuardError('destination_invalid', 'the destination is not an E.164 number');
  if (!list.includes(to)) throw new DestinationGuardError('destination_not_allowed', 'the destination is not on TEST_DESTINATION_ALLOWLIST');
  const checkedTo = String(to);
  return dial(checkedTo);
}
