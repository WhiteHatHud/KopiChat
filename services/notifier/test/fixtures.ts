import type { EnqueueRequest, TaskQueue } from '@kopichat/cloud';
import { buildAlertDedupKey } from '@kopichat/core';
import { hashOutboxKey, MemoryStore, type Organization, type OutboxEntry, type Resident, type StoredCase } from '@kopichat/store';
import { DeliveryError, type ChannelSender, type Senders } from '../src/channels.js';
import type { WorkerDeps } from '../src/worker.js';

export const NOW = new Date('2026-10-02T03:00:00.000Z');

export function entry(overrides: Partial<OutboxEntry> = {}): OutboxEntry {
  const key = overrides.idempotencyKey ?? buildAlertDedupKey('case-1', 'emergency', 'family', overrides.channel ?? 'sms', overrides.address ?? '+6591230002');
  return {
    id: hashOutboxKey(key),
    idempotencyKey: key,
    caseId: 'case-1',
    residentId: 'res-1',
    orgId: 'org-1',
    urgency: 'emergency',
    recipient: 'family',
    channel: 'sms',
    address: '+6591230002',
    subject: '[KopiChat Immediate action] About Mdm Lim',
    body: '[KopiChat Immediate action] Mdm Lim reported sudden symptoms.\nPlease contact Mdm Lim right away (or call 995 in an emergency).\nDetails: https://app.example/family',
    priority: 'immediate',
    status: 'pending',
    attempts: 0,
    createdAt: NOW.toISOString(),
    ...overrides,
  };
}

export function storedCase(overrides: Partial<StoredCase> = {}): StoredCase {
  return {
    id: 'case-1',
    residentId: 'res-1',
    orgId: 'org-1',
    rule: 'I1',
    autoUrgency: 'emergency',
    status: 'open',
    detections: [],
    firstDetectedAt: NOW.toISOString(),
    updatedAt: NOW.toISOString(),
    notifications: [],
    ...overrides,
  };
}

/** Verified unless the test says otherwise, so messages go out as they do for a real AAC care organisation. */
export function organization(id: string, overrides: Partial<Organization> = {}): Organization {
  return {
    id,
    name: 'Heartland Active Ageing Centre',
    timeZone: 'Asia/Singapore',
    status: 'active',
    verifiedAt: '2026-09-01T00:00:00.000Z',
    verifiedBy: 'migration',
    billing: { plan: 'internal', email: 'billing@example.sg', limits: { residents: 50, members: 10 } },
    createdAt: '2026-09-01T00:00:00.000Z',
    createdBy: 'migration',
    updatedAt: '2026-09-01T00:00:00.000Z',
    ...overrides,
  };
}

export class FakeSender implements ChannelSender {
  readonly sent: OutboxEntry[] = [];
  readonly errors: unknown[] = [];

  async send(e: OutboxEntry): Promise<{ providerId?: string }> {
    const err = this.errors.shift();
    if (err) throw err;
    this.sent.push(e);
    return { providerId: `P${this.sent.length}` };
  }

  failWith(...errors: unknown[]): this {
    this.errors.push(...errors);
    return this;
  }
}

export class FakeQueue implements TaskQueue {
  readonly tasks: EnqueueRequest[] = [];
  fail = false;

  async enqueue(req: EnqueueRequest): Promise<'created' | 'exists'> {
    if (this.fail) throw new Error('tasks unavailable');
    if (this.tasks.some((t) => t.name === req.name)) return 'exists';
    this.tasks.push(req);
    return 'created';
  }
}

export const retryable = () => new DeliveryError('Twilio 503: unavailable', true, '20500');
export const permanent = () => new DeliveryError('Twilio 400: invalid To', false, '21211');

function resident(): Resident {
  return {
    id: 'res-1', orgId: 'org-1', name: 'Mdm Lim', preferredName: 'Auntie Mei', phone: '+6591230001',
    channel: 'pstn', callTime: '10:00', timeZone: 'Asia/Singapore', active: true,
    vulnerability: { livesAlone: true, hasCloseSupporter: true, needsCare: false, chronicConditions: [] },
    staff: { name: 'AAC care team', phone: '+6561230000' },
    family: { name: 'Wei Ming', email: 'weiming@example.sg', sms: '+6591230002' },
    familyLookup: ['+6591230002', 'weiming@example.sg'],
    consent: { shareMood: true, recordedAt: NOW.toISOString(), recordedBy: 'staff-1' },
    serviceStartedAt: NOW.toISOString(), createdAt: NOW.toISOString(), updatedAt: NOW.toISOString(),
  };
}

export async function setup(opts: { entries?: OutboxEntry[]; senders?: Senders; now?: () => Date; organization?: Partial<Organization>; withResident?: boolean } = {}) {
  const store = new MemoryStore();
  store.seedAccounts({ organizations: [organization('org-1', opts.organization)] });
  if (opts.withResident !== false) await store.createResident(resident());
  await store.putCase(storedCase());
  await store.enqueueOutbox(opts.entries ?? [entry()]);
  const sms = new FakeSender();
  const queue = new FakeQueue();
  let clock = NOW.getTime();
  const deps: WorkerDeps = {
    store,
    senders: opts.senders ?? { sms },
    queue,
    now: opts.now ?? (() => new Date(clock)),
    config: { maxAttempts: 3, leaseSec: 60, sweepAgeSec: 120 },
  };
  const advance = (sec: number) => {
    clock += sec * 1000;
  };
  return { store, sms, queue, deps, advance };
}
