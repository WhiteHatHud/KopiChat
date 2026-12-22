import { useEffect, useState } from 'react';
import { useAccount } from '../account';
import { ApiError, requestJson } from '../api';
import { useAuth } from '../auth';
import { formatManualCallStatus, isManualCallActive, pollDecision, runPollStep, type CallProgress, type PollState } from '../callNow';
import { formatSgPhone } from '../format';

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
    // Every request is decided by `pollDecision` when it is scheduled and when its timer fires, and
    // `runPollStep` decides again after the token wait, so none starts late or after cleanup.
    let state: PollState = { last: null, terminalSince: null, errors: 0 };
    const decide = () => {
      const d = pollDecision(state, performance.now());
      state = d.state;
      return d;
    };
    const schedule = () => {
      const d = decide();
      if (d.keep) timer = setTimeout(fire, d.delayMs);
    };
    const fire = () => {
      if (!stop && decide().keep) void poll();
    };
    const poll = async () => {
      const step = await runPollStep(
        {
          token,
          request: (t) => requestJson<CallProgress>(`/api/residents/${residentId}/calls/${callId}`, t),
          now: () => performance.now(),
          isCancelled: () => stop,
        },
        state,
      );
      if (stop) return;
      state = step.state;
      if (step.progress) setProgress(step.progress);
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
