import { useEffect, useState } from 'react';
import { useAccount } from '../account';
import { ApiError, requestJson } from '../api';
import { useAuth } from '../auth';
import { formatManualCallStatus, isManualCallActive, pollDecision, type CallProgress, type PollState } from '../callNow';
import { formatSgPhone } from '../format';

const POLL_MS = 3000;

/**
 * Asks KopiChat to ring the senior now, through the same path as the daily call, and
 * then follows that call until it ends. `busyCallId` is the call already holding the line, if any.
 */
export function CallNowButton({ residentId, name, phone, busyCallId }: { residentId: string; name: string; phone: string; busyCallId?: string }) {
  const { token } = useAuth();
  const { current } = useAccount();
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [callId, setCallId] = useState<string | undefined>(busyCallId);
  const [progress, setProgress] = useState<CallProgress | null>(null);

  useEffect(() => {
    if (!callId) return;
    let stop = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Every request is decided by `pollDecision`, both when it is scheduled and when its timer fires.
    let state: PollState = { last: null, terminalSince: null, errors: 0 };
    const decide = () => {
      const d = pollDecision(state, performance.now());
      state = d.state;
      return d.keep;
    };
    const schedule = () => {
      if (decide()) timer = setTimeout(fire, POLL_MS);
    };
    const fire = () => {
      if (!stop && decide()) void poll();
    };
    const poll = async () => {
      try {
        const p = await requestJson<CallProgress>(`/api/residents/${residentId}/calls/${callId}`, await token());
        if (stop) return;
        state = { ...state, last: p, errors: 0 };
        setProgress(p);
      } catch {
        if (stop) return;
        state = { ...state, errors: state.errors + 1 };
      }
      schedule();
    };
    void poll();
    return () => {
      stop = true;
      if (timer) clearTimeout(timer);
    };
  }, [callId, residentId, token]);

  const call = async () => {
    setBusy(true);
    setError('');
    try {
      const res = await requestJson<{ callId: string }>(`/api/residents/${residentId}/calls`, await token(), { method: 'POST' });
      setProgress(null);
      setCallId(res.callId);
      setConfirming(false);
    } catch (err) {
      const other = err instanceof ApiError && err.status === 409 ? (err.body as { callId?: string } | null)?.callId : undefined;
      if (other) {
        setCallId(other);
        setConfirming(false);
      } else {
        setError(err instanceof Error ? err.message : 'Could not ask KopiChat to call');
      }
    } finally {
      setBusy(false);
    }
  };

  const underWay = progress ? isManualCallActive(progress.status) : !!callId;
  if (current && !current.verified && !callId) {
    return <p className="meta call-now">Calling from here starts once KopiChat has verified your organization.</p>;
  }
  return (
    <div className="stack call-now">
      {progress && (
        <p className={underWay ? '' : 'meta'} role="status">
          {formatManualCallStatus(progress, name)}
        </p>
      )}
      {!underWay && !confirming && (
        <p>
          <button className="ghost" type="button" onClick={() => { setError(''); setConfirming(true); }}>
            Call now
          </button>
        </p>
      )}
      {!underWay && confirming && (
        <div className="stack confirm notice">
          <p>
            Call {name} on {formatSgPhone(phone)} now? KopiChat will say the AAC care team asked it to call. The call is recorded and checked like the daily check-in.
          </p>
          <div className="row">
            <button type="button" disabled={busy} onClick={() => void call()}>
              {busy ? 'Asking…' : `Call ${name} now`}
            </button>
            <button className="ghost" type="button" disabled={busy} onClick={() => setConfirming(false)}>
              Cancel
            </button>
          </div>
        </div>
      )}
      {error && <p className="error" role="alert">{error}</p>}
    </div>
  );
}
