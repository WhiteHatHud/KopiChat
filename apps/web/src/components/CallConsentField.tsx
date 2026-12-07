import { PDPA_PRIVACY_NOTICE } from '../privacy';
import { PrivacyNotice } from './PrivacyNotice';

export function CallConsentField({ required = false, renewal = false }: { required?: boolean; renewal?: boolean }) {
  return (
    <fieldset className="stack">
      <legend>{renewal ? 'Before restarting calls' : 'Before the first call (Singapore PDPA)'}</legend>
      <p>
        Read this short explanation to the senior and answer their questions. They can reply in their own words; they do not need to read a script aloud.
      </p>
      <blockquote>
        {renewal
          ? 'KopiChat is an AI companion that calls daily. Calls are recorded and reviewed with Google Gemini to help your Active Ageing Centre care team. KopiChat may alert and connect your care team and next-of-kin in an emergency. Your choice about regular next-of-kin summaries is separate. Do you agree to restart daily calls?'
          : PDPA_PRIVACY_NOTICE.firstUsePrompt}
      </blockquote>
      <p>
        <strong>A brief reply is enough:</strong> “{PDPA_PRIVACY_NOTICE.agreement}”
      </p>
      <details>
        <summary>Full PDPA privacy notice and support</summary>
        <PrivacyNotice />
      </details>
      <label className="check">
        <input type="checkbox" name="callConsent" required={required} />
        I explained KopiChat and answered their questions. The senior explicitly agreed.
      </label>
      {!required && (
        <p className="meta">
          Leave unticked if they have not agreed. You can save their details now; calls will wait for approval.
        </p>
      )}
    </fieldset>
  );
}
