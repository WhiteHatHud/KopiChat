export const STREAM_PATH: '/twilio/stream';
export const GATEWAY_SERVICE: string;
export const DEFAULT_GATEWAY_REGION: string;
export const TOKEN_SECRET: string;
export const FORM_LABELS: readonly string[];

export function gatewayHost(projectNumber: string, region?: string): string;
export function streamUrl(projectNumber: string, region?: string): string;
export function checkStreamUrl(url: string | undefined): string[];
export function parseForms(raw: string | undefined): { errors: string[]; forms: string[]; rendered: string };
export function validatePinnedVersion(v: string | undefined): boolean;

type Env = Record<string, string | undefined>;

export function gateAStatic(env: Env): {
  errors: string[];
  rendered: { mode: string | undefined; forms: string | undefined; tokenVersion: string | undefined; nextVersion: string | undefined };
};
export function gateATelephony(env: Env): { errors: string[]; rendered: Record<string, unknown> };
export function gateAUrl(env: Env, projectNumber: string, region?: string): { errors: string[]; url: string | undefined };
export function checkOperatorInputs(env: Env, names: readonly string[]): string[];
export function validateRenderedList(
  text: string,
  opts: { allowedKeys: readonly string[]; requiredKeys?: readonly string[]; kind?: 'env' | 'secrets'; pinnedKeys?: readonly string[] },
): { errors: string[]; pairs: Array<[string, string]> };
type Rendered = { errors: string[]; rendered: string };
export function renderGatewayEnv(env: Env, derived: Record<string, string>): Rendered;
export function renderGatewaySecrets(env: Env): Rendered;
export function renderTelephonyEnv(env: Env, derived: Record<string, string>): Rendered;
export function renderTelephonySecrets(env: Env): Rendered;
export function renderTelephonyAttach(url: string): Rendered;
export function checkQueueKnobs(env: Env): { errors: string[]; maxAttempts: string; maxRetryDuration: string | undefined };

export interface GateBInput {
  gateway: Record<string, any>;
  /** Absent only for a gateway-side read (`expected.gatewayOnly`); otherwise a missing document fails the gate. */
  telephony?: Record<string, any>;
  callQueue?: Record<string, any>;
  expected: { forms: string; tokenVersion: string; nextVersion?: string; drill?: boolean; gatewayOnly?: boolean; streamUrl?: string };
}
export interface GateBCheck {
  id: 'B1' | 'B2' | 'B3' | 'B4';
  status: 'pass' | 'fail' | 'unconfirmed' | 'skipped';
  reasons: string[];
}
export interface GateBResult {
  ok: boolean;
  scope: 'full' | 'gateway';
  checks: GateBCheck[];
}
export function servingRevisions(
  gateway: Record<string, any>,
  telephony: Record<string, any>,
): { errors: string[]; gateway: string; telephony: string };
export function evaluateGateB(input: GateBInput): GateBResult;
export function formatGateB(result: GateBResult): string;
