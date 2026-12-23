import type { DialPhase1ClientArgs, DialPhase1MinimalArgs, DialPhase23Args, PlaceCallClient } from './dial.mjs';

interface Creds {
  accountSid: string;
  apiKeySid: string;
  apiKeySecret: string;
  from: string;
  to: string;
  apiBaseUrl: string;
  /** The raw TEST_DESTINATION_ALLOWLIST text, or undefined when unset. */
  allowlist: string | undefined;
}
type FetchFn = DialPhase23Args['fetch'];

export function phase1MinimalDialArgs(a: { fetch: FetchFn; config: Creds; demoUrl: boolean; twiml: string }): DialPhase1MinimalArgs;
export function phase1ClientDialArgs(a: { client: PlaceCallClient; config: Creds; twiml: string }): DialPhase1ClientArgs;
export function phase2DialArgs(a: { fetch: FetchFn; cfg: Creds; twimlUrl: string; statusUrl: string | undefined }): DialPhase23Args;
export function phase3DialArgs(a: { fetch: FetchFn; cfg: Creds; twimlUrl: string }): DialPhase23Args;
