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
