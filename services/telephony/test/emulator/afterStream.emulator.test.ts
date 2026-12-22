import { FirestoreStore, type CallRecord } from '@kopichat/store';
import { describe, expect, it } from 'vitest';
import { emulatorHost, openEmulatorDb } from '../../../../packages/store/test/emulator/emulatorDb.js';
import { oneShotGate } from '../../../../packages/store/test/emulator/interleave.js';
import { handlePostStreamTwiml } from '../../src/bridge.js';
import { makeDeps, NOW, resident } from '../fixtures.js';

/**
 * The after-stream decision (`updateCall` inside `handlePostStreamTwiml`, ADR 0008) on a real Firestore
 * transaction: the telephony fixtures, with the in-memory store replaced by `FirestoreStore` on the emulator.
 * Run with `npm run test:emulator:store`; skipped without FIRESTORE_EMULATOR_HOST. Contention cannot be
 * interleaved on purpose, so each test races repeatedly and asserts what must hold in every interleaving.
 */
const IDS = { residentId: 'res-1', callId: '2026-10-02-0' };
const ROUNDS = 8;
const EMERGENCY = { at: NOW.toISOString(), caseId: 'case-1' };

const dropped = (): CallRecord => ({
  id: IDS.callId,
  residentId: IDS.residentId,
  source: 'live',
  status: 'in_progress',
  channel: 'pstn',
  startedAt: NOW.toISOString(),
  analysisPending: false,
  createdAt: NOW.toISOString(),
  attempt: 0,
  localDate: '2026-10-02',
  providerCallId: 'CA1',
  streamToken: 'stream-secret',
  streams: 1,
  connection: { attempts: 1, currentId: 'att-1', admittedId: 'att-1', reservedAt: NOW.toISOString() },
  conversation: { endedBy: 'stream_dropped', at: NOW.toISOString(), stream: 1, attemptId: 'att-1' },
});

const isConference = (xml: string) => xml.includes('<Conference');
const attemptIn = (xml: string) => /name="attemptId" value="([^"]+)"/.exec(xml)?.[1];

describe.skipIf(!emulatorHost)('after-stream decision on Firestore (emulator)', { timeout: 120_000 }, () => {
  async function setup() {
    const { store, clear, second } = await openEmulatorDb('demo-kopichat-afterstream');
    const ctx = makeDeps({ voiceStreamUrl: 'wss://gw.example/twilio/stream' });
    ctx.deps.sleep = async () => {};
    const deps = { ...ctx.deps, store };
    return { deps, store, clear, second };
  }
  const seed = async (s: Awaited<ReturnType<typeof setup>>, patch: Partial<CallRecord> = {}) => {
    await s.clear();
    await s.store.createResident(resident('res-1'));
    await s.store.createCallIfAbsent({ ...dropped(), ...patch });
  };

  it('is a FirestoreStore, not the in-memory fixture store', async () => {
    const s = await setup();
    expect(s.deps.store).toBeInstanceOf(FirestoreStore);
  });

  it('reserves one successor and answers both requests alike when Twilio repeats the same request at once', async () => {
    const s = await setup();
    for (let round = 0; round < ROUNDS; round++) {
      await seed(s);
      const answers = await Promise.all(Array.from({ length: 4 }, () => handlePostStreamTwiml(s.deps, IDS, 'att-1')));
      const stored = (await s.store.getCall('res-1', IDS.callId))!.connection!;
      expect(stored, `round ${round}`).toMatchObject({ attempts: 2, successorOf: 'att-1' });
      for (const xml of answers) {
        expect(xml).toContain('<Stream');
        expect(attemptIn(xml)).toBe(stored.currentId);
      }
    }
  });

  it('bridges an emergency committed by another client after the decision read the call, and changes nothing else (deterministic)', async () => {
    const s = await setup();
    await seed(s);
    // The handler's first read returns the call without an emergency; it then waits until the emergency is on the record.
    const gate = oneShotGate();
    const gated = new Proxy(s.store, {
      get(target, prop) {
        if (prop === 'getCall') {
          return async (...a: Parameters<typeof target.getCall>) => {
            const read = await target.getCall(...a);
            await gate.pass();
            return read;
          };
        }
        const v = Reflect.get(target, prop, target);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });
    const answer = handlePostStreamTwiml({ ...s.deps, store: gated }, IDS, 'att-1');
    await gate.reached;
    const before = (await s.store.getCall('res-1', IDS.callId))!;
    expect(before.emergency).toBeUndefined();
    await (await s.second()).updateCall('res-1', IDS.callId, (c) => ({ ...c, emergency: EMERGENCY })); // a second client commits it
    gate.release();
    const xml = await answer;
    expect(isConference(xml)).toBe(true);
    expect(xml).not.toContain('<Stream');
    const stored = (await s.store.getCall('res-1', IDS.callId))!;
    expect(stored.emergency).toEqual(EMERGENCY);
    // No attempt was reserved: the connection state is what it was before the handler ran.
    expect(stored.connection).toEqual(before.connection);
    expect(stored.connection).toMatchObject({ attempts: 1, currentId: 'att-1' });
    expect(stored.conversation).toEqual(before.conversation);
    expect(stored.streams).toBe(before.streams);
  });

  it('bridges an emergency that commits while the decision runs (randomized, supplementary): the answer is a conference, or a reservation that the record shows', async () => {
    const s = await setup();
    const seen = { conference: 0, reconnect: 0 };
    for (let round = 0; round < ROUNDS; round++) {
      await seed(s);
      // The emergency write starts after a different delay each round, to land on both sides of the decision.
      const delay = [0, 2, 5, 10, 20, 40, 80, 160][round % 8]!;
      const [xml] = await Promise.all([
        handlePostStreamTwiml(s.deps, IDS, 'att-1'),
        new Promise((r) => setTimeout(r, delay)).then(() => s.store.updateCall('res-1', IDS.callId, (c) => ({ ...c, emergency: EMERGENCY }))),
      ]);
      const stored = (await s.store.getCall('res-1', IDS.callId))!;
      expect(stored.emergency, `round ${round}`).toEqual(EMERGENCY); // the emergency write is never lost
      if (isConference(xml)) {
        seen.conference++;
      } else {
        // The reservation committed first: its attempt is the one on the record, and the emergency is still there.
        expect(xml).toContain('<Stream');
        expect(attemptIn(xml)).toBe(stored.connection!.currentId);
        expect(stored.connection).toMatchObject({ attempts: 2 });
        seen.reconnect++;
      }
      // Whichever came first, the next request for the same attempt is bridged.
      expect(isConference(await handlePostStreamTwiml(s.deps, IDS, 'att-1'))).toBe(true);
      expect(isConference(await handlePostStreamTwiml(s.deps, IDS, stored.connection!.currentId))).toBe(true);
    }
    console.info(`[contention] emergency vs after-stream decision: ${seen.conference} conference, ${seen.reconnect} reconnect-then-emergency`);
  });

  it('never reserves an attempt once an emergency is on the record', async () => {
    const s = await setup();
    await seed(s, { emergency: EMERGENCY });
    const answers = await Promise.all(Array.from({ length: 4 }, () => handlePostStreamTwiml(s.deps, IDS, 'att-1')));
    expect(answers.every(isConference)).toBe(true);
    expect((await s.store.getCall('res-1', IDS.callId))!.connection).toMatchObject({ attempts: 1, currentId: 'att-1' });
  });

  it('keeps an emergency written by another writer when the decision write races a failure record', async () => {
    const s = await setup();
    for (let round = 0; round < ROUNDS; round++) {
      // At the stream cap the decision writes a failure record (apology). A concurrent emergency write must survive it.
      await seed(s, { streams: 3, connection: { attempts: 3, currentId: 'att-3', admittedId: 'att-3', reservedAt: NOW.toISOString() }, conversation: { endedBy: 'stream_dropped', at: NOW.toISOString(), stream: 3, attemptId: 'att-3' } });
      const [xml] = await Promise.all([
        handlePostStreamTwiml(s.deps, IDS, 'att-3'),
        s.store.updateCall('res-1', IDS.callId, (c) => ({ ...c, emergency: EMERGENCY })),
      ]);
      const stored = (await s.store.getCall('res-1', IDS.callId))!;
      expect(stored.emergency, `round ${round}`).toEqual(EMERGENCY);
      // Either the emergency was seen (conference) or the failure was decided first and the emergency landed after it.
      expect(isConference(xml) || xml.includes('technical problem')).toBe(true);
      expect(isConference(await handlePostStreamTwiml(s.deps, IDS, 'att-3'))).toBe(true);
    }
  });
});
