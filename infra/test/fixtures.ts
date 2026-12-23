import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { streamUrl } from '../streamDeploy.mjs';

// Synthetic `gcloud run services describe --format=json` documents, trimmed to what Gate B reads.
// The values describe a deployment made with the approved test configuration of the deploy-script tests.

export const PN = '123456789012';

type Obj = Record<string, any>;

export interface DescribeOptions {
  region?: string;
  forms?: string;
  mode?: string;
  tokenVersion?: string;
  nextVersion?: string;
  /** Extra gateway environment entries (name, plaintext value). */
  gatewayEnv?: Record<string, string>;
  /** The URL telephony carries; `null` leaves VOICE_STREAM_URL off. */
  voiceUrl?: string | null;
  telephonyTokenVersion?: string;
  /** What telephony runs with as TWILIO_VOICE_FROM (read by the scripts when the variable is not supplied). */
  telephonyVoiceFrom?: string;
  /** The serving revision each service reports (default r1). */
  gatewayRevision?: string;
  telephonyRevision?: string;
  /** What the gateway runs with as PUBLIC_STREAM_URL, instead of the derived URL (it must still be in its URL inventory). */
  gatewayPublicUrl?: string;
  /** Further URLs the gateway reports in its inventory. */
  gatewayExtraUrls?: string[];
}

export function service(env: Record<string, string>, secrets: Record<string, [string, string]>, url: string, urls: string[] = [url], revision = 'r1'): Obj {
  return {
    metadata: { annotations: { 'run.googleapis.com/urls': JSON.stringify(urls) } },
    spec: {
      template: {
        spec: {
          containers: [
            {
              env: [
                ...Object.entries(env).map(([name, value]) => ({ name, value })),
                ...Object.entries(secrets).map(([name, [n, k]]) => ({ name, valueFrom: { secretKeyRef: { name: n, key: k } } })),
              ],
            },
          ],
        },
      },
    },
    status: { url, latestCreatedRevisionName: revision, latestReadyRevisionName: revision, traffic: [{ revisionName: revision, percent: 100 }] },
  };
}

export function describeDocs(o: DescribeOptions = {}): { gateway: Obj; telephony: Obj } {
  const region = o.region ?? 'us-central1';
  const url = streamUrl(PN, region);
  const host = url.replace('wss://', '').replace('/twilio/stream', '');
  const gwSecrets: Record<string, [string, string]> = { TWILIO_AUTH_TOKEN: ['twilio-auth-token', o.tokenVersion ?? '3'] };
  if (o.nextVersion) gwSecrets.TWILIO_AUTH_TOKEN_NEXT = ['twilio-auth-token', o.nextVersion];
  const gateway = service(
    { STREAM_SIGNATURE_MODE: o.mode ?? 'enforce', STREAM_SIGNATURE_FORMS: o.forms ?? 'wss+wss_slash', PUBLIC_STREAM_URL: o.gatewayPublicUrl ?? url, ...(o.gatewayEnv ?? {}) },
    gwSecrets,
    `https://${host}`,
    [`https://${host}`, ...(o.gatewayExtraUrls ?? [])],
    o.gatewayRevision ?? 'r1',
  );
  const telEnv: Record<string, string> = { TWILIO_VOICE_FROM: o.telephonyVoiceFrom ?? '+6500000000' };
  if (o.voiceUrl !== null) telEnv.VOICE_STREAM_URL = o.voiceUrl ?? url;
  const telephony = service(telEnv, { TWILIO_AUTH_TOKEN: ['twilio-auth-token', o.telephonyTokenVersion ?? o.tokenVersion ?? '3'] }, 'https://kopichat-telephony-x.run.app', ['https://kopichat-telephony-x.run.app'], o.telephonyRevision ?? 'r1');
  return { gateway, telephony };
}

/** Writes the documents the gcloud stub serves for `run services describe <service> --format=json`. */
export function writeDescribeDir(dir: string, o: DescribeOptions = {}, extra: { queue?: object } = {}): string {
  const json = join(dir, 'json');
  mkdirSync(json, { recursive: true });
  const { gateway, telephony } = describeDocs(o);
  writeFileSync(join(json, 'kopichat-voice-gateway.json'), JSON.stringify(gateway));
  writeFileSync(join(json, 'kopichat-telephony.json'), JSON.stringify(telephony));
  writeFileSync(join(json, 'queue.json'), JSON.stringify(extra.queue ?? { retryConfig: { maxAttempts: 10 } }));
  return json;
}
