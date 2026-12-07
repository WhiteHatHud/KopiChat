import { useId } from 'react';
import { formatInstrumentSummary, formatItemNumbers } from '../format';
import type { Severity } from '../signals';
import type { Screening } from '../types';
import { SeverityChip } from './Signals';

const verdict = (meets: boolean | null) =>
  meets === null ? 'Needs more answers' : meets ? 'Criteria met' : 'Below criteria';
const severity = (meets: boolean | null): Severity => (meets === null ? 'none' : meets ? 'today' : 'good');

/**
 * Functional ageing check-in summary for Singapore AAC care teams and community nurses.
 * Combines seven functional domains with published English instruments (ULS-3, PHQ-2, FRAIL, STEADI),
 * explicitly flagging unsettled domains rather than claiming a diagnosis.
 */
export function ScreeningCard({ screening }: { screening: Screening }) {
  const headingId = useId();
  const { overall } = screening;
  const met = screening.domains.filter((d) => d.criterion !== 0 && d.meets === true);
  const share = overall.of ? Math.round((overall.answered / overall.of) * 100) : 0;
  const tone = (meets: boolean | null) => `badge ${meets === null ? 'action' : meets ? 'urgent' : 'watch'}`;

  return (
    <section className="card stack case-screening" aria-labelledby={headingId}>
      <div className="cluster case-card-head">
        <h2 id={headingId}>Functional check-in questions</h2>
        <SeverityChip
          spoken={false}
          severity={severity(overall.meets)}
          label={overall.meets === null ? 'Not enough answers yet' : verdict(overall.meets)}
          detail="Items 1 to 20 across functional domains."
        />
      </div>
      <div className="case-meter">
        <span className="case-meter-bar" aria-hidden="true">
          <span style={{ inlineSize: `${share}%` }} />
        </span>
        <span>
          <strong>
            {overall.answered} of {overall.of}
          </strong>{' '}
          answered{overall.flagged ? ` · ${overall.flagged} flagged` : ''}
        </span>
      </div>
      {met.length > 0 && (
        <ul className="cluster case-chips" aria-label="Domains that meet their criteria">
          {met.map((d) => (
            <li key={d.domain}>
              <SeverityChip
                spoken={false}
                severity="today"
                label={`${d.label}: criteria met`}
                detail={`${d.flagged} flagged of ${d.answered} answered.`}
              />
            </li>
          ))}
        </ul>
      )}

      <details className="disclosure">
        <summary>
          Each functional domain and published scales
          <span className="disclosure-peek peek-when-closed">{screening.loneliness.summary}</span>
        </summary>
        <div className="stack disclosure-body">
          <p className="meta">
            KopiChat gently weaves two standardized English functional check-in questions into each daily chat across seven ageing domains. These results guide AAC follow-up and are not a medical diagnosis.
          </p>

          <div className="table-scroll" role="region" aria-label="Functional check-in results" tabIndex={0}>
            <table className="screening">
              <thead>
                <tr>
                  <th scope="col">Domain</th>
                  <th scope="col">Answered</th>
                  <th scope="col">Flagged</th>
                  <th scope="col">Status</th>
                </tr>
              </thead>
              <tbody>
                {screening.domains.map((d) => (
                  <tr key={d.domain}>
                    <th scope="row">
                      {d.label}
                      {d.missing.length > 0 && (
                        <span className="meta">
                          {' '}
                          · {formatItemNumbers(d.missing)} cannot be asked by phone
                        </span>
                      )}
                    </th>
                    <td>{d.answered} of {d.of}</td>
                    <td>{d.flagged}</td>
                    <td>
                      {d.criterion === 0 ? (
                        <span className="meta">No criterion of its own</span>
                      ) : (
                        <span className={tone(d.meets)}>{verdict(d.meets)}</span>
                      )}
                    </td>
                  </tr>
                ))}
                <tr>
                  <th scope="row">Items 1–20 together</th>
                  <td>{overall.answered} of {overall.of}</td>
                  <td>{overall.flagged}</td>
                  <td>
                    <span className={tone(overall.meets)}>{verdict(overall.meets)}</span>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>

          <div>
            <h3>Published instruments</h3>
            <p className="meta">
              The same answers read against published cutoffs for ULS-3, PHQ-2, FRAIL, and STEADI — useful when sharing context with a polyclinic doctor, GP, or community nurse.
            </p>
            {screening.instruments.map((i) => (
              <p key={i.instrument}>
                <strong>{i.instrument}</strong> {formatInstrumentSummary(i)}
              </p>
            ))}
          </div>

          <div>
            <p className="reason">{screening.loneliness.summary}</p>
            <p className="meta">
              {screening.shareMood
                ? 'Next-of-kin updates about mood and companionship are approved.'
                : 'Next-of-kin updates about mood and companionship are not approved.'}
            </p>
          </div>
        </div>
      </details>
    </section>
  );
}
