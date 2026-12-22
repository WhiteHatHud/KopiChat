export interface DialResult {
  ok: boolean;
  status: number;
  json: Record<string, any>;
}

interface FetchDial {
  fetch: (url: string, init: any) => Promise<{ ok: boolean; status: number; json(): Promise<any> }>;
  /** Defaults to https://api.twilio.com. */
  apiBaseUrl?: string;
  accountSid: string;
  /** The full Authorization header value, for example `Basic <base64>`. */
  authHeader: string;
  to: string;
  from: string;
  /** Raw list, comma-separated E.164, or an array. Missing or malformed refuses. */
  allowlist: unknown;
  statusCallback?: string;
  statusCallbackEvents?: string[];
  timeoutMs?: number;
}

export type DialPhase1MinimalArgs = FetchDial & ({ url: string; twiml?: undefined } | { twiml: string; url?: undefined });
export type DialPhase23Args = FetchDial & { url: string; twiml?: undefined };

export interface PlaceCallClient {
  placeCall(input: { to: string; from: string; twiml: string; ringTimeoutSec: number; maxCallSec: number }): Promise<{ providerCallId: string }>;
}

export interface DialPhase1ClientArgs {
  client: PlaceCallClient;
  to: string;
  from: string;
  twiml: string;
  allowlist: unknown;
  ringTimeoutSec?: number;
  maxCallSec?: number;
}

export function dialPhase1Minimal(args: DialPhase1MinimalArgs): Promise<DialResult>;
export function dialPhase1Client(args: DialPhase1ClientArgs): Promise<{ providerCallId: string }>;
export function dialPhase2(args: DialPhase23Args): Promise<DialResult>;
export function dialPhase3(args: DialPhase23Args): Promise<DialResult>;
