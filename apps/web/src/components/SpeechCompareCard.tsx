import { useEffect, useId, useRef, useState } from 'react';
import { ApiError, requestBlob } from '../api';
import { useAuth } from '../auth';
import {
  compareResponseLatency,
  evaluateMetricShift,
  formatCompactMetric,
  formatSgShortDay,
  summarizeAnswerRepairs,
} from '../speech';
import type { ComparedAnswer, SpeechComparison } from '../types';
import { expiredMediaLabel } from './RecordingPlayer';

const answerKey = (a: ComparedAnswer) => `${a.callId}:${a.startMs}-${a.endMs}`;

/**
 * Staff only: what changed in the recent calls, and earlier and recent answers to the same set
 * questions side by side. Each answer is fetched on its own from the recording, and the server
 * checks PDPA retention every time.
 */
export function SpeechCompareCard({ residentId, comparison, name = 'them' }: { residentId: string; comparison: SpeechComparison; name?: string }) {
  const { token } = useAuth();
  const headingId = useId();
  const audio = useRef<HTMLAudioElement>(null);
  const urls = useRef(new Map<string, string>());
  const loading = useRef<AbortController | null>(null);
  const [playing, setPlaying] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    const cached = urls.current;
    return () => {
      loading.current?.abort();
      audio.current?.pause();
      for (const url of cached.values()) URL.revokeObjectURL(url);
    };
  }, []);

  const stop = () => {
    audio.current?.pause();
    setPlaying(null);
  };

  const play = async (a: ComparedAnswer) => {
    const el = audio.current;
    if (!el) return;
    const key = answerKey(a);
    if (playing === key) return stop();
    stop();
    loading.current?.abort();
    setError('');
    let url = urls.current.get(key);
    if (!url) {
      const abort = new AbortController();
      loading.current = abort;
      setBusy(key);
      try {
        const path = `/api/residents/${encodeURIComponent(residentId)}/calls/${encodeURIComponent(a.callId)}/recording?startMs=${a.startMs}&endMs=${a.endMs}`;
        const blob = await requestBlob(path, await token(), { signal: abort.signal });
        if (abort.signal.aborted) return;
        url = URL.createObjectURL(blob);
        urls.current.set(key, url);
      } catch (err) {
        if (abort.signal.aborted) return;
        setError(err instanceof ApiError && err.reason === 'media_expired'
          ? `${expiredMediaLabel()} The answer from ${formatSgShortDay(a.at)} can no longer be played.`
          : `Could not load the answer from ${formatSgShortDay(a.at)}. ${err instanceof Error ? err.message : ''}`.trim());
        return;
      } finally {
        if (!abort.signal.aborted) setBusy(null);
      }
    }
    el.src = url;
    setPlaying(key);
    el.play().catch((err: unknown) => {
      setPlaying(null);
      setError(err instanceof DOMException && err.name === 'NotAllowedError'
        ? `The answer from ${formatSgShortDay(a.at)} is ready. Press Play again to hear it.`
        : `Could not play the answer from ${formatSgShortDay(a.at)}.`);
    });
  };

  const recentLabel = comparison.averagedOver ? `the last ${comparison.averagedOver} calls on average` : 'recent calls on average';
  return (
    <section className="stack case-speech-compare" aria-labelledby={headingId}>
      <h3 id={headingId}>Earlier calls and recent calls</h3>
      {comparison.changes.length > 0 ? (
        <>
          <p className="meta">
            What changed: the bold figure is {recentLabel}, against the usual figure. Red marks a move in the direction that calls for a closer look, green a move the other way; each row also says so in words.
          </p>
          <ul className="speech-compare-changes" aria-label="What changed">
            {comparison.changes.map((c) => {
              const v = evaluateMetricShift(c);
              return (
                <li key={c.feature} className={`speech-change speech-change-${v.tone}`}>
                  <strong>{c.label}</strong>
                  <span className="speech-change-values">
                    <span className="meta">usual {formatCompactMetric(c.feature, c.baselineMean)}</span>
                    <span aria-hidden="true">→</span>
                    <span className="speech-change-recent" title={recentLabel}>
                      {formatCompactMetric(c.feature, c.recentMean)}
                    </span>
                  </span>
                  <span className="speech-change-badge">
                    <span aria-hidden="true">{v.arrow}</span> {v.words}
                    {v.percent && ` (${v.percent})`}
                  </span>
                </li>
              );
            })}
          </ul>
        </>
      ) : (
        <p className="meta">This detection has no record of which speech features changed.</p>
      )}
      {comparison.callId && (
        <p className="meta">
          Recent calls with a recording: {comparison.recentRecordings} of {comparison.recentCalls}. Earlier calls with a recording: {comparison.usualRecordings} of {comparison.usualCalls}.
        </p>
      )}

      {comparison.message && <p role="status">{comparison.message}</p>}

      {comparison.questions.map((q) => (
        <figure key={q.itemId} className="speech-compare-pair stack stack-s">
          <figcaption>
            <strong>“{q.question}”</strong>
          </figcaption>
          <div className="speech-compare-sides">
            <AnswerSide label={q.usualFromBaseline ? 'Usual' : 'Earlier'} answer={q.usual} playing={playing} busy={busy} onPlay={play} />
            <AnswerSide label="Recent" answer={q.recent} against={q.usual} playing={playing} busy={busy} onPlay={play} />
          </div>
        </figure>
      ))}

      {error && <p className="error" role="alert">{error}</p>}
      {comparison.questions.length > 0 && (
        <p className="meta">
          “Usual” answers come from {name}’s first weeks, which their usual range is measured from. When those recordings are gone, the answer comes from the latest call before the recent ones, marked “Earlier”. Each answer plays from the last moment of KopiChat’s question, so the pause before {name} answers can be heard (after a pause of more than 8 seconds, from just before the answer), and stops when the answer ends. The stops and restarts listed are those heard in the recording of that answer; one answer is too short to say whether there are more than usual, so they are listed without a mark.
        </p>
      )}
      <audio ref={audio} preload="none" aria-label="Answer recording" onEnded={() => setPlaying(null)}>
        <track kind="captions" />
      </audio>
    </section>
  );
}

function AnswerSide({
  label,
  answer,
  against,
  playing,
  busy,
  onPlay,
}: {
  label: string;
  answer: ComparedAnswer;
  against?: ComparedAnswer;
  playing: string | null;
  busy: string | null;
  onPlay: (a: ComparedAnswer) => Promise<void>;
}) {
  const key = answerKey(answer);
  const isPlaying = playing === key;
  const change = against ? compareResponseLatency(against.responseMs, answer.responseMs) : null;
  const repairs = summarizeAnswerRepairs(answer.repairs);
  return (
    <div className={`speech-compare-side${change ? ` speech-side-${change.tone}` : ''}`}>
      <div className="speech-side-head">
        <p className="meta">
          {label} · {formatSgShortDay(answer.at)}
        </p>
        <p>
          <strong>{answer.answer}</strong>
        </p>
      </div>
      <div className="speech-side-timing">
        {answer.responseMs !== undefined && (
          <p className="meta">
            {answer.responseMs === null
              ? 'Started answering before the question ended'
              : `Started answering ${formatCompactMetric('responseLatencyMs', answer.responseMs)} after the question`}
          </p>
        )}
        {change && (
          <p className={`speech-answer-change speech-answer-${change.tone}`}>
            <span aria-hidden="true">{change.tone === 'concern' ? '↑' : '↓'}</span> {change.text}
          </p>
        )}
        {repairs && (
          <div className="meta speech-answer-repairs">
            <p>{repairs.count}</p>
            {repairs.heard.length > 0 && (
              <ul aria-label={`Stops and restarts heard in the ${label.toLowerCase()} answer`}>
                {repairs.heard.map((h, i) => <li key={i}>{h}</li>)}
              </ul>
            )}
          </div>
        )}
      </div>
      <blockquote className="quote">
        <p className="line-clamp">“{answer.quote}”</p>
      </blockquote>
      <div>
        <button
          type="button"
          disabled={busy === key}
          aria-label={`${isPlaying ? 'Stop' : 'Play'} ${label.toLowerCase()} answer from ${formatSgShortDay(answer.at)}`}
          onClick={() => void onPlay(answer)}
        >
          {busy === key ? 'Loading…' : isPlaying ? 'Stop' : 'Play'}
        </button>
      </div>
    </div>
  );
}
