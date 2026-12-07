import { describe, expect, it } from 'vitest';
import {
  DEFAULT_GATEWAY_POLICY,
  acquireVoiceCallPermit,
  acquireVoiceProbePermit,
  categorizeVoiceError,
  checkVoiceAvailability,
  createHealthyBreaker,
  loadVoiceBreakerConfig,
  logVoiceFailure,
  resetVoiceBreaker,
  type GatewayBreaker,
} from '../src/voiceBreaker.js';

const NOW = new Date('2026-10-08T09:21:00.000Z');
const at = (ms: number) => new Date(NOW.getTime() + ms);
const POLICY = DEFAULT_GATEWAY_POLICY;

const SPEND_CAP =
  'closed: 1008 Spend cap breached for project: projects/871712096742 for service: aiplatform.googleapis.com. Correlation id: 8710404284673';

describe('categorizeVoiceError', () => {
  it('identifies systemic faults', () => {
    for (const reason of [
      SPEND_CAP,
      'closed: 1008 policy',
      'error: Billing account disabled',
      'error: 429 RESOURCE_EXHAUSTED',
      'error: Resource exhausted: please retry',
      'error: 403 PERMISSION_DENIED on aiplatform.googleapis.com',
      'error: Permission denied on resource project kopichat-sg',
      'error: UNAUTHENTICATED',
      'error: NOT_FOUND: model gemini-3.8-live',
      'error: Publisher Model `gemini-3.8-live` was not found or your project does not have access to it',
    ]) {
      expect(categorizeVoiceError(reason)).toBe('systemic');
    }
  });

  it('treats unknown or transient socket closes as transient', () => {
    for (const reason of ['closed: 1011 internal error', 'error: socket hang up', 'closed: 1006', '', undefined]) {
      expect(categorizeVoiceError(reason)).toBe('transient');
    }
  });
});

describe('voice circuit breaker', () => {
  it('trips immediately on systemic faults and after threshold on transient faults', () => {
    const b = logVoiceFailure(createHealthyBreaker(NOW.toISOString()), SPEND_CAP, NOW);
    expect(b).toMatchObject({ failures: 1, fault: 'systemic', since: NOW.toISOString() });
    expect(checkVoiceAvailability(b, NOW, POLICY)).toBe('down');

    let t: GatewayBreaker = createHealthyBreaker(NOW.toISOString());
    for (let i = 1; i < POLICY.transientFailures; i++) {
      t = logVoiceFailure(t, 'closed: 1006', at(i * 1000));
      expect(checkVoiceAvailability(t, at(i * 1000), POLICY)).toBe('working');
    }
    t = logVoiceFailure(t, 'closed: 1006', at(9000));
    expect(checkVoiceAvailability(t, at(9000), POLICY)).toBe('down');
  });

  it('coordinates probes, trial calls, and recovery cleanly', () => {
    expect(checkVoiceAvailability(null, NOW, POLICY)).toBe('working');
    expect(acquireVoiceCallPermit(null, NOW, POLICY)).not.toBeNull();

    let b = logVoiceFailure(createHealthyBreaker(NOW.toISOString()), SPEND_CAP, NOW);
    expect(acquireVoiceProbePermit(b, at(POLICY.cooldownMs - 1000), POLICY)).toBeNull();
    const probed = acquireVoiceProbePermit(b, at(POLICY.cooldownMs), POLICY)!;
    expect(probed.probedAt).toBe(at(POLICY.cooldownMs).toISOString());
    expect(acquireVoiceProbePermit(probed, at(POLICY.cooldownMs), POLICY)).toBeNull();

    const recovered = resetVoiceBreaker(probed, at(POLICY.cooldownMs + 5000));
    expect(recovered).toMatchObject({ failures: 0 });
    expect(checkVoiceAvailability(recovered, at(POLICY.cooldownMs + 5000), POLICY)).toBe('working');

    const healthy = createHealthyBreaker(NOW.toISOString());
    expect(resetVoiceBreaker(healthy, at(1000))).toBe(healthy);
    expect(acquireVoiceCallPermit(healthy, at(1000), POLICY)).toBe(healthy);

    const stale = logVoiceFailure(createHealthyBreaker(NOW.toISOString()), SPEND_CAP, NOW);
    const later = at(POLICY.probeStaleMs);
    expect(checkVoiceAvailability(stale, later, POLICY)).toBe('probe');
    const claimed = acquireVoiceCallPermit(stale, later, POLICY)!;
    expect(acquireVoiceCallPermit(claimed, later, POLICY)).toBeNull();
  });

  it('validates environment config', () => {
    expect(loadVoiceBreakerConfig({})).toEqual(POLICY);
    expect(loadVoiceBreakerConfig({ GATEWAY_COOLDOWN_SEC: '300', GATEWAY_TRANSIENT_FAILURES: '2' })).toEqual({
      cooldownMs: 300_000,
      probeStaleMs: 1_200_000,
      transientFailures: 2,
    });
    expect(() => loadVoiceBreakerConfig({ GATEWAY_COOLDOWN_SEC: '0' })).toThrow(/GATEWAY_COOLDOWN_SEC/);
    expect(() => loadVoiceBreakerConfig({ GATEWAY_TRANSIENT_FAILURES: '0' })).toThrow(/GATEWAY_TRANSIENT_FAILURES/);
  });
});
