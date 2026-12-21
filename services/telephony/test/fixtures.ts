import { DEFAULT_GATEWAY_POLICY, loadBudgetSettings, PDPA_PRIVACY_NOTICE, type GatewayPolicy } from '@kopichat/core';
import { MemoryStore, type Organization, type Resident } from '@kopichat/store';
import type { EnqueueRequest, TaskCallerVerifier, TaskQueue } from '@kopichat/cloud';
import type { CallDeps } from '../src/calls.js';
import { TelephonyError, type PlaceCallRequest, type TelephonyProvider } from '../src/twilio.js';

/** 10:00:30 SGT on 2026-10-02 */
export const NOW = new Date('2026-10-02T02:00:30.000Z');
export const AUTH_TOKEN = 'test-auth-token';
export const BASE_URL = 'https://telephony.example.run.app';

export function resident(id: string, overrides: Partial<Resident> = {}): Resident {
  return {
    id,
    orgId: 'org-1',
    name: 'Tan Mei Ling',
    preferredName: 'Auntie Mei',
    phone: '+6591230001',
    channel: 'pstn',
    callTime: '10:00',
    timeZone: 'Asia/Singapore',
    vulnerability: { livesAlone: true, hasCloseSupporter: false, needsCare: false, chronicConditions: [] },
    staff: { name: 'Lim Wei Ming', phone: '+6561230000', email: 'staff@example.org' },
    familyLookup: [],
    serviceStartedAt: '2026-09-01T00:00:00.000Z',
    active: true,
    callConsent: { accepted: true, noticeVersion: PDPA_PRIVACY_NOTICE.version, recordedAt: '2026-09-01T00:00:00.000Z', recordedBy: 'staff-1' },
    createdAt: '2026-09-01T00:00:00.000Z',
    updatedAt: '2026-09-01T00:00:00.000Z',
    ...overrides,
  };
}

/** Verified unless the test says otherwise, so calls are placed as they are for a real AAC or care organisation. */
export function organization(id: string, overrides: Partial<Organization> = {}): Organization {
  return {
    id,
    name: 'Tampines Active Ageing Centre',
    timeZone: 'Asia/Singapore',
    status: 'active',
    verifiedAt: '2026-09-01T00:00:00.000Z',
    verifiedBy: 'migration',
    billing: { plan: 'internal', email: 'billing@example.org', limits: { residents: 50, members: 10 } },
    createdAt: '2026-09-01T00:00:00.000Z',
    createdBy: 'migration',
    updatedAt: '2026-09-01T00:00:00.000Z',
    ...overrides,
  };
}

export class FakeQueue implements TaskQueue {
  readonly tasks: EnqueueRequest[] = [];
  failFor = new Set<string>();

  async enqueue(req: EnqueueRequest): Promise<'created' | 'exists'> {
    if ([...this.failFor].some((id) => req.name.includes(id))) throw new Error('tasks unavailable');
    if (this.tasks.some((t) => t.name === req.name)) return 'exists';
    this.tasks.push(req);
    return 'created';
  }
}

export class FakeTelephony implements TelephonyProvider {
  readonly calls: PlaceCallRequest[] = [];
  next: ((req: PlaceCallRequest) => Promise<{ providerCallId: string }>) | null = null;

  async placeCall(req: PlaceCallRequest): Promise<{ providerCallId: string }> {
    this.calls.push(req);
    if (this.next) return this.next(req);
    return { providerCallId: `CA${String(this.calls.length).padStart(32, '0')}` };
  }

  failWith(err: Error): void {
    this.next = async () => Promise.reject(err);
  }
}

export const retryable = () => new TelephonyError('Twilio 503: Service Unavailable', true);
export const unverified = () => new TelephonyError('Twilio 400: The number is unverified', false, '21219');

export class FakeVerifier implements TaskCallerVerifier {
  async verify(authorization: string | undefined): Promise<void> {
    if (authorization !== 'Bearer good') throw new Error('nope');
  }
}

export function makeDeps(
  overrides: { now?: () => Date; voiceStreamUrl?: string; monthlyCapUsd?: number; gateway?: Partial<GatewayPolicy> } = {},
) {
  const store = new MemoryStore();
  store.seedAccounts({ organizations: [organization('org-1')] });
  const queue = new FakeQueue();
  const telephony = new FakeTelephony();
  let tokens = 0;
  const clock = { now: NOW };
  const deps: CallDeps = {
    store,
    queue,
    telephony,
    config: {
      publicBaseUrl: BASE_URL,
      ...(overrides.voiceStreamUrl ? { voiceStreamUrl: overrides.voiceStreamUrl } : {}),
      sayVoice: 'Google.en-SG-Standard-A',
      ringTimeoutSec: 30,
      maxCallSec: 480,
      maxAttempts: 3,
      retryDelaySec: 180,
      dispatchLookbackMin: 10,
      maxConversationSec: 480,
      twilio: { voiceFrom: '+6531580000' },
      // A cap no test reaches by accident; the tests about the ceiling set their own.
      spend: loadBudgetSettings({ AI_MONTHLY_CAP_USD: String(overrides.monthlyCapUsd ?? 1000) }),
      gateway: { ...DEFAULT_GATEWAY_POLICY, ...overrides.gateway },
    },
    now: overrides.now ?? (() => clock.now),
    // The after-stream deadline follows the test clock, so a slow step can be simulated by moving it.
    monotonicMs: () => clock.now.getTime(),
    newToken: () => `token-${++tokens}`,
  };
  return { deps, store, queue, telephony, clock };
}
