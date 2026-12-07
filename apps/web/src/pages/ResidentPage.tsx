import { useRef, useState, type FormEvent } from 'react';
import { Link, useNavigate } from 'react-router';
import { useAccount } from '../account';
import { requestJson } from '../api';
import { useAuth } from '../auth';
import { CallConsentField } from '../components/CallConsentField';
import { readResidentForm, ResidentFields } from '../components/ResidentFields';
import { DEFAULT_TIME_ZONE } from '../i18n';
import { PDPA_PRIVACY_NOTICE } from '../privacy';
import { usePageTitle } from '../title';

export function ResidentPage() {
  usePageTitle('Add a senior');
  const { token } = useAuth();
  const { current } = useAccount();
  const navigate = useNavigate();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const errorRef = useRef<HTMLParagraphElement>(null);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const body = {
      ...readResidentForm(form),
      timeZone: current?.timeZone ?? DEFAULT_TIME_ZONE,
      ...(form.get('callConsent') === 'on' ? { callConsent: { accepted: true, noticeVersion: PDPA_PRIVACY_NOTICE.version } } : {}),
    };
    setBusy(true);
    setError('');
    try {
      await requestJson('/api/residents', await token(), { method: 'POST', body: JSON.stringify(body) });
      void navigate('/staff/residents', { state: { added: body.name } });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save this senior');
      requestAnimationFrame(() => errorRef.current?.focus());
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="stack page narrow">
      <p className="back-link"><Link to="/staff/residents"><span aria-hidden="true">← </span>Back to seniors</Link></p>
      <form className="card stack resident-form" autoComplete="off" onSubmit={(e) => void submit(e)}>
        <h1>Add a senior</h1>
        <p className="meta">Fields marked optional can be left empty. Phone numbers include the Singapore country code, such as +65 9123 4567.</p>
        <ResidentFields timeZone={current?.timeZone} />
        <CallConsentField />
        {error && <p ref={errorRef} className="error" role="alert" tabIndex={-1}>{error}</p>}
        <div className="row form-actions">
          <button type="submit" disabled={busy}>{busy ? 'Saving…' : 'Save senior'}</button>
        </div>
      </form>
    </div>
  );
}
