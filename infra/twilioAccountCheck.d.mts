export interface AccountCheckCredentials {
  accountSid: string;
  authToken: string;
  keySid: string;
}
export interface AccountCheckReport {
  a4a: { status: number; match: boolean };
  a4b: { status: number; match: boolean };
  ok: boolean;
}
export function parseCredentials(text: string): AccountCheckCredentials;
export function readCredentialFile(path: string): AccountCheckCredentials;
export function runAccountCheck(
  a: AccountCheckCredentials & { fetch: typeof fetch; keysVia?: 'v2010' | 'iam' },
): Promise<AccountCheckReport>;
export function formatAccountReport(r: AccountCheckReport): string;
