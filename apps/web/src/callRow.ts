import { formatCallStatus } from './format';
import type { Severity } from './signals';

const STATUS_SEVERITY: Record<string, Severity> = { completed: 'good', no_answer: 'soon', failed: 'system' };

/**
 * The status chip on a case-page call row. `reach` is the API's reading of the call. A call that ended
 * `stream_dropped` or `gateway_error` has status `completed`, but nobody spoke with the senior, so it reads
 * like a failed call, as "Talked in N of M" and the Calls indicator already do. Without `reach` (an older
 * response) the status decides, as before.
 */
export function callRowChip(call: { status: string; reach?: 'reached' | 'missed' | 'service_fault' | 'pending' }): { label: string; severity: Severity } {
  const status = call.reach === 'service_fault' ? 'failed' : call.status;
  return { label: formatCallStatus(status), severity: STATUS_SEVERITY[status] ?? 'none' };
}
