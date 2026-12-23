import { describe, expect, it } from 'vitest';
import { evaluateGateB, formatGateB, streamUrl } from '../streamDeploy.mjs';

const PN = '123456789012';
const URL_ = streamUrl(PN, 'us-central1');
const HOST = new URL(URL_.replace('wss:', 'https:')).host;

type Obj = Record<string, any>;

/** A `gcloud run services describe --format=json` document, trimmed to what the evaluator reads. */
function service(over: { env?: Obj; secrets?: Obj; traffic?: any[]; urls?: string[]; statusUrl?: string; ready?: string; created?: string } = {}): Obj {
  const env = [
    ...Object.entries(over.env ?? {}).map(([name, value]) => ({ name, value })),
    ...Object.entries(over.secrets ?? {}).map(([name, v]: [string, any]) => ({ name, valueFrom: { secretKeyRef: { name: v[0], key: v[1] } } })),
  ];
  const created = over.created ?? 'gw-00005';
  return {
    metadata: { annotations: { 'run.googleapis.com/urls': JSON.stringify(over.urls ?? [`https://${HOST}`]) } },
    spec: { template: { spec: { containers: [{ env }] } } },
    status: {
      url: over.statusUrl ?? `https://${HOST}`,
      latestCreatedRevisionName: created,
      latestReadyRevisionName: over.ready ?? created,
      traffic: over.traffic ?? [{ revisionName: created, percent: 100, latestRevision: true }],
    },
  };
}

const goodGateway = () =>
  service({
    env: { STREAM_SIGNATURE_MODE: 'enforce', STREAM_SIGNATURE_FORMS: 'wss+wss_slash', PUBLIC_STREAM_URL: URL_ },
    secrets: { TWILIO_AUTH_TOKEN: ['twilio-auth-token', '3'] },
  });
const goodTelephony = () =>
  service({
    env: { VOICE_STREAM_URL: URL_, TWILIO_VOICE_FROM: '+6500000000' },
    secrets: { TWILIO_AUTH_TOKEN: ['twilio-auth-token', '3'] },
    urls: ['https://kopichat-telephony-x.run.app'],
    statusUrl: 'https://kopichat-telephony-x.run.app',
  });
const queue = (retry: Obj) => ({ retryConfig: retry });
const expected = { forms: 'wss+wss_slash', tokenVersion: '3' };

function run(over: Partial<{ gateway: Obj; telephony: Obj; callQueue: Obj; expected: Obj }> = {}) {
  return evaluateGateB({ gateway: goodGateway(), telephony: goodTelephony(), expected, ...over } as any);
}
const status = (r: ReturnType<typeof run>, id: string) => r.checks.find((c: any) => c.id === id)!.status;

describe('Gate B read-back (B1 to B4)', () => {
  it('passes the approved deployment', () => {
    const r = run();
    expect(r.checks.map((c: any) => [c.id, c.status])).toEqual([
      ['B1', 'pass'],
      ['B2', 'pass'],
      ['B3', 'pass'],
      ['B4', 'skipped'],
    ]);
    expect(r.ok).toBe(true);
  });

  describe('B1', () => {
    const cases: Array<[string, (g: Obj) => Obj]> = [
      ['mode is not enforce', (g) => patchEnv(g, 'STREAM_SIGNATURE_MODE', 'report')],
      ['mode is missing', (g) => dropEnv(g, 'STREAM_SIGNATURE_MODE')],
      ['forms differ', (g) => patchEnv(g, 'STREAM_SIGNATURE_FORMS', 'wss')],
      ['token is at latest', (g) => patchSecret(g, 'TWILIO_AUTH_TOKEN', ['twilio-auth-token', 'latest'])],
      ['token is another version', (g) => patchSecret(g, 'TWILIO_AUTH_TOKEN', ['twilio-auth-token', '2'])],
      ['an unexpected NEXT token is mounted', (g) => patchSecret(g, 'TWILIO_AUTH_TOKEN_NEXT', ['twilio-auth-token', '4'])],
      ['the forced drop is set', (g) => patchEnv(g, 'FORCE_LIVE_DROP', 'resident:30')],
    ];
    it.each(cases)('fails when %s', (_n, mutate) => {
      expect(status(run({ gateway: mutate(goodGateway()) }), 'B1')).toBe('fail');
    });

    it('fails when the template is not the revision that serves', () => {
      const g = goodGateway();
      g.status.latestReadyRevisionName = 'gw-00004';
      g.status.traffic = [{ revisionName: 'gw-00004', percent: 100 }];
      expect(status(run({ gateway: g }), 'B1')).toBe('fail');
    });

    it('requires the expected NEXT pin when one is expected', () => {
      const g = patchSecret(goodGateway(), 'TWILIO_AUTH_TOKEN_NEXT', ['twilio-auth-token', '4']);
      expect(status(run({ gateway: g, expected: { ...expected, nextVersion: '4' } }), 'B1')).toBe('pass');
      expect(status(run({ expected: { ...expected, nextVersion: '4' } }), 'B1')).toBe('fail');
    });

    it('fails when the telephony template is not the revision that serves, so its pin and URL prove nothing', () => {
      const t = goodTelephony();
      t.status.latestReadyRevisionName = 'tel-00004';
      const r = run({ telephony: t });
      expect(status(r, 'B1')).toBe('fail');
      expect(status(r, 'B2')).toBe('fail');
      expect(status(r, 'B3')).toBe('fail');
    });

    it('fails when telephony verifies webhooks with another token version than the gateway', () => {
      const t = patchSecret(goodTelephony(), 'TWILIO_AUTH_TOKEN', ['twilio-auth-token', '2']);
      expect(status(run({ telephony: t }), 'B1')).toBe('fail');
    });
  });

  describe('the secondary token entry', () => {
    it('fails when no secondary token is expected and a PLAINTEXT TWILIO_AUTH_TOKEN_NEXT value is present', () => {
      const g = patchEnv(goodGateway(), 'TWILIO_AUTH_TOKEN_NEXT', 'plaintext-not-a-secret');
      const r = run({ gateway: g });
      expect(status(r, 'B1')).toBe('fail');
      expect(formatGateB(r)).not.toContain('plaintext-not-a-secret');
    });

    it('fails when no secondary token is expected and an empty TWILIO_AUTH_TOKEN_NEXT entry is present', () => {
      const g = patchEnv(goodGateway(), 'TWILIO_AUTH_TOKEN_NEXT', '');
      expect(status(run({ gateway: g }), 'B1')).toBe('fail');
    });

    it('fails when a secondary token is expected but the entry is plaintext, not a secret reference', () => {
      const g = patchEnv(goodGateway(), 'TWILIO_AUTH_TOKEN_NEXT', 'plaintext-not-a-secret');
      expect(status(run({ gateway: g, expected: { ...expected, nextVersion: '4' } }), 'B1')).toBe('fail');
    });

    it('fails when the primary token is a plaintext value', () => {
      const g = patchEnv(dropEnv(goodGateway(), 'TWILIO_AUTH_TOKEN'), 'TWILIO_AUTH_TOKEN', 'plaintext-not-a-secret');
      expect(status(run({ gateway: g }), 'B1')).toBe('fail');
    });

    it('fails on a duplicated token entry', () => {
      const g = patchSecret(goodGateway(), 'TWILIO_AUTH_TOKEN', ['twilio-auth-token', '3']);
      envList(g).push({ name: 'TWILIO_AUTH_TOKEN', valueFrom: { secretKeyRef: { name: 'twilio-auth-token', key: '2' } } });
      expect(status(run({ gateway: g }), 'B1')).toBe('fail');
    });
  });

  describe('a URL inventory that cannot be read is unconfirmed, never a pass', () => {
    const annotation = 'run.googleapis.com/urls';
    const breakers: Array<[string, (g: Obj) => void]> = [
      ['an annotation that is not JSON', (g) => (g.metadata.annotations[annotation] = '{not json')],
      ['an annotation that is JSON but not a list', (g) => (g.metadata.annotations[annotation] = JSON.stringify({ a: 1 }))],
      ['a list with a non-string entry', (g) => (g.metadata.annotations[annotation] = JSON.stringify([`https://${HOST}`, 7]))],
      ['an empty list', (g) => (g.metadata.annotations[annotation] = '[]')],
      ['an annotation that is not a string', (g) => (g.metadata.annotations[annotation] = [`https://${HOST}`])],
      ['no annotation', (g) => delete g.metadata.annotations[annotation]],
      ['no annotations at all', (g) => delete g.metadata.annotations],
      ['no metadata', (g) => delete g.metadata],
    ];
    it.each(breakers)('gateway with %s: B2 and B3 are unconfirmed and the gate is not ok', (_n, patch) => {
      const g = goodGateway();
      patch(g);
      const r = run({ gateway: g });
      expect(status(r, 'B2')).toBe('unconfirmed');
      expect(status(r, 'B3')).toBe('unconfirmed');
      expect(r.ok).toBe(false);
    });

    it('telephony with an unreadable inventory: B3 is unconfirmed and the gate is not ok', () => {
      const t = goodTelephony();
      t.metadata.annotations[annotation] = 'nope';
      const r = run({ telephony: t });
      expect(status(r, 'B3')).toBe('unconfirmed');
      expect(r.ok).toBe(false);
    });

    it('a failing check still wins over an unconfirmed one', () => {
      const g = goodGateway();
      g.metadata.annotations[annotation] = 'nope';
      const r = run({ gateway: g, telephony: patchEnv(goodTelephony(), 'VOICE_STREAM_URL', `${URL_}/`) });
      expect(status(r, 'B2')).toBe('fail');
    });
  });

  describe('gateway side only (read before telephony is attached)', () => {
    const gw = { ...expected, gatewayOnly: true, streamUrl: URL_ };
    const only = (gateway: Obj, e = gw) => evaluateGateB({ gateway, expected: e });
    it('passes the approved gateway without any telephony document, and says it is partial', () => {
      const r = only(goodGateway());
      expect(r.ok).toBe(true);
      expect(r.checks.map((c: Obj) => c.id)).toEqual(['B1', 'B2', 'B3', 'B4']);
      expect(status(r, 'B4')).toBe('skipped');
      expect(formatGateB(r)).toMatch(/GATE B \(gateway side\) pass/);
    });
    it.each([
      ['mode', patchEnv(goodGateway(), 'STREAM_SIGNATURE_MODE', 'off')],
      ['forms', patchEnv(goodGateway(), 'STREAM_SIGNATURE_FORMS', 'wss')],
      ['forced drop', patchEnv(goodGateway(), 'FORCE_LIVE_DROP', 'resident:30')],
      ['token pin', patchSecret(goodGateway(), 'TWILIO_AUTH_TOKEN', ['twilio-auth-token', '9'])],
      ['plaintext next', patchEnv(goodGateway(), 'TWILIO_AUTH_TOKEN_NEXT', 'x')],
      ['host not a service url', patchEnv(goodGateway(), 'PUBLIC_STREAM_URL', 'wss://elsewhere.example/twilio/stream')],
    ])('fails on %s', (_n, g) => {
      const r = only(g);
      expect(r.ok).toBe(false);
      expect(formatGateB(r)).toMatch(/GATE B \(gateway side\) fail/);
    });
    it('an unreadable inventory is unconfirmed here too', () => {
      const g = goodGateway();
      g.metadata.annotations['run.googleapis.com/urls'] = 'x';
      expect(only(g).ok).toBe(false);
    });
    const OTHER_HOST = 'kopichat-voice-gateway-other.us-central1.run.app';
    const twoHosts = (publicUrl: string) => {
      const g = patchEnv(goodGateway(), 'PUBLIC_STREAM_URL', publicUrl);
      g.metadata.annotations['run.googleapis.com/urls'] = JSON.stringify([`https://${HOST}`, `https://${OTHER_HOST}`]);
      return g;
    };
    it('requires the exact derived URL, not any host of the gateway inventory', () => {
      const r = only(twoHosts(`wss://${OTHER_HOST}/twilio/stream`));
      expect(r.ok).toBe(false);
      expect(status(r, 'B2')).toBe('fail');
      expect(only(twoHosts(URL_)).ok).toBe(true);
    });
    it('does not pass without an expected URL to compare against', () => {
      const { streamUrl: _omit, ...noUrl } = gw;
      expect(only(goodGateway(), noUrl as any).ok).toBe(false);
    });
    it('the full gate compares both services with the expected URL when one is given', () => {
      expect(run({ gateway: twoHosts(`wss://${OTHER_HOST}/twilio/stream`), telephony: patchEnv(goodTelephony(), 'VOICE_STREAM_URL', `wss://${OTHER_HOST}/twilio/stream`), expected: { ...expected, streamUrl: URL_ } }).ok).toBe(false);
      expect(run({ expected: { ...expected, streamUrl: URL_ } }).ok).toBe(true);
    });
    it('does not turn a missing telephony document into a pass of the full gate', () => {
      const r = evaluateGateB({ gateway: goodGateway(), telephony: undefined as any, expected });
      expect(r.ok).toBe(false);
    });
  });

  describe('B2', () => {
    it('fails when the gateway URL host is not one of the service URLs', () => {
      const g = patchEnv(goodGateway(), 'PUBLIC_STREAM_URL', 'wss://elsewhere.example/twilio/stream');
      expect(status(run({ gateway: g }), 'B2')).toBe('fail');
    });

    it('accepts the project-number form when the service reports it among its URLs, not only status.url', () => {
      const g = service({
        env: { STREAM_SIGNATURE_MODE: 'enforce', STREAM_SIGNATURE_FORMS: 'wss+wss_slash', PUBLIC_STREAM_URL: URL_ },
        secrets: { TWILIO_AUTH_TOKEN: ['twilio-auth-token', '3'] },
        statusUrl: 'https://kopichat-voice-gateway-hash-uc.a.run.app',
        urls: ['https://kopichat-voice-gateway-hash-uc.a.run.app', `https://${HOST}`],
      });
      expect(status(run({ gateway: g }), 'B2')).toBe('pass');
    });

    it('fails when telephony differs by one byte, whichever script set it last', () => {
      for (const v of [`${URL_}/`, URL_.replace('wss:', 'https:'), URL_.replace('/twilio/stream', '/twilio/stream2')]) {
        expect(status(run({ telephony: patchEnv(goodTelephony(), 'VOICE_STREAM_URL', v) }), 'B2')).toBe('fail');
      }
      expect(status(run({ telephony: dropEnv(goodTelephony(), 'VOICE_STREAM_URL') }), 'B2')).toBe('fail');
    });

    it('fails when the configured path is not exactly /twilio/stream', () => {
      const bad = `wss://${HOST}/twilio/stream/`;
      const g = patchEnv(goodGateway(), 'PUBLIC_STREAM_URL', bad);
      const t = patchEnv(goodTelephony(), 'VOICE_STREAM_URL', bad);
      expect(status(run({ gateway: g, telephony: t }), 'B2')).toBe('fail');
    });
  });

  describe('B3', () => {
    it('fails when traffic is split', () => {
      const g = goodGateway();
      g.status.traffic = [
        { revisionName: 'gw-00005', percent: 90 },
        { revisionName: 'gw-00004', percent: 10 },
      ];
      expect(status(run({ gateway: g }), 'B3')).toBe('fail');
    });

    it('fails on a revision tag, which keeps a URL reachable at zero traffic', () => {
      const g = goodGateway();
      g.status.traffic = [
        { revisionName: 'gw-00005', percent: 100 },
        { revisionName: 'gw-00004', percent: 0, tag: 'old', url: 'https://old---x.run.app' },
      ];
      expect(status(run({ gateway: g }), 'B3')).toBe('fail');
    });

    it('fails when the latest created revision is not ready', () => {
      const g = service({ ready: 'gw-00004', created: 'gw-00005', traffic: [{ revisionName: 'gw-00004', percent: 100 }] });
      expect(status(run({ gateway: patchAll(g, goodGateway()) }), 'B3')).toBe('fail');
    });

    it('fails when an extra service URL is not accounted for (a custom domain)', () => {
      const g = patchAnnotationUrls(goodGateway(), [`https://${HOST}`, 'https://custom.example']);
      expect(status(run({ gateway: g }), 'B3')).toBe('fail');
    });
  });

  describe('B4', () => {
    const drill = { ...expected, drill: true };
    it('passes both limits read back', () => {
      const r = run({ expected: drill, callQueue: queue({ maxAttempts: 1, maxRetryDuration: '0s' }) });
      expect(status(r, 'B4')).toBe('pass');
    });
    it('fails when attempts is not 1', () => {
      expect(status(run({ expected: drill, callQueue: queue({ maxAttempts: 10, maxRetryDuration: '0s' }) }), 'B4')).toBe('fail');
    });
    it('fails when the duration is positive', () => {
      expect(status(run({ expected: drill, callQueue: queue({ maxAttempts: 1, maxRetryDuration: '3600s' }) }), 'B4')).toBe('fail');
    });
    it('is unconfirmed, not passed, when the duration is absent from the read-back', () => {
      const r = run({ expected: drill, callQueue: queue({ maxAttempts: 1 }) });
      expect(status(r, 'B4')).toBe('unconfirmed');
      expect(r.ok).toBe(false);
    });
    it('is unconfirmed without a queue document', () => {
      expect(status(run({ expected: drill }), 'B4')).toBe('unconfirmed');
    });
  });

  it('prints check names and statuses only: no value from either document', () => {
    const text = formatGateB(run({ telephony: patchEnv(goodTelephony(), 'VOICE_STREAM_URL', 'wss://SECRETHOST.example/twilio/stream') }));
    expect(text).toMatch(/B2 fail/);
    expect(text).not.toMatch(/SECRETHOST|\+6500000000|kopichat-voice-gateway|run\.app|twilio-auth-token/);
  });
});

function clone<T>(o: T): T {
  return JSON.parse(JSON.stringify(o));
}
function envList(s: Obj) {
  return s.spec.template.spec.containers[0].env as any[];
}
function patchEnv(s: Obj, name: string, value: string) {
  const c = clone(s);
  const list = envList(c).filter((e) => e.name !== name);
  list.push({ name, value });
  c.spec.template.spec.containers[0].env = list;
  return c;
}
function dropEnv(s: Obj, name: string) {
  const c = clone(s);
  c.spec.template.spec.containers[0].env = envList(c).filter((e) => e.name !== name);
  return c;
}
function patchSecret(s: Obj, name: string, [secret, key]: [string, string]) {
  const c = clone(s);
  const list = envList(c).filter((e) => e.name !== name);
  list.push({ name, valueFrom: { secretKeyRef: { name: secret, key } } });
  c.spec.template.spec.containers[0].env = list;
  return c;
}
function patchAnnotationUrls(s: Obj, urls: string[]) {
  const c = clone(s);
  c.metadata.annotations['run.googleapis.com/urls'] = JSON.stringify(urls);
  return c;
}
/** `service()` builds an empty template; keep the good gateway's template with the odd status. */
function patchAll(odd: Obj, good: Obj) {
  const c = clone(good);
  c.status = odd.status;
  return c;
}
