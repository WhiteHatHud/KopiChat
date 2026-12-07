import { useState, type ChangeEvent } from 'react';
import { encodeSandboxDestId, useSandboxDestinations, type DemoDestinationOption } from '../demo';
import { formatSgPhone } from '../format';
import { DEFAULT_TIME_ZONE } from '../i18n';
import { formatCallTimeZone } from '../schedule';
import type { Photo, Portrait, Resident } from '../types';
import { isPhoto, PORTRAITS, portraitSrc } from './ResidentAvatar';
import { StaffInChargeField } from './StaffInChargeField';

/**
 * A demo organization's numbers are picked from its test phones, never typed: the browser only
 * ever has them masked, so the current one is recognised by its masked form.
 */
function TestPhoneSelect({ name, label, current, required, destinations }: {
  name: string;
  label: string;
  current: string | undefined;
  required: boolean;
  destinations: DemoDestinationOption[];
}) {
  const phones = destinations.filter((d): d is DemoDestinationOption & { phone: string } => d.phone !== null);
  const chosen = phones.find((d) => d.phone === current);
  return (
    <label>
      {label}
      <select name={name} required={required} defaultValue={chosen ? encodeSandboxDestId(chosen.id) : ''}>
        <option value="" disabled={required}>{required ? 'Choose a test phone' : 'None'}</option>
        {phones.map((d) => (
          <option key={d.id} value={encodeSandboxDestId(d.id)}>{d.label} ({formatSgPhone(d.phone)})</option>
        ))}
      </select>
    </label>
  );
}

/** Small enough to send with every queue item (the API refuses anything over 200,000 characters). */
const PHOTO_SIZE = 256;

/** The middle square of the picture, scaled down to a JPEG. */
async function squarePhoto(file: File): Promise<Photo> {
  const image = await createImageBitmap(file);
  const side = Math.min(image.width, image.height);
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = PHOTO_SIZE;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('This browser cannot resize pictures.');
  context.fillStyle = '#fff';
  context.fillRect(0, 0, PHOTO_SIZE, PHOTO_SIZE);
  context.drawImage(image, (image.width - side) / 2, (image.height - side) / 2, side, side, 0, 0, PHOTO_SIZE, PHOTO_SIZE);
  image.close();
  return canvas.toDataURL('image/jpeg', 0.85) as Photo;
}

function PortraitField({ current }: { current: Portrait | undefined }) {
  const [photo, setPhoto] = useState<Photo | null>(current && isPhoto(current) ? current : null);
  const [uploads, setUploads] = useState(0);
  const [error, setError] = useState<string | null>(null);

  async function upload(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    setError(null);
    try {
      setPhoto(await squarePhoto(file));
      setUploads((n) => n + 1);
    } catch {
      setError('That file could not be read as a picture. Try a JPEG or PNG photo.');
    }
  }

  return (
    <div className="portrait-field">
      <span id="portrait-label" className="control-label">Picture beside their name</span>
      <div className="portrait-options" role="radiogroup" aria-labelledby="portrait-label">
        {photo && (
          <label key={uploads} className="portrait-option portrait-option-none">
            <input type="radio" name="portrait" value={photo} defaultChecked={uploads > 0 || current === photo} />
            <img src={photo} alt="" className="portrait-preview" />
            <span>Uploaded photo</span>
          </label>
        )}
        {PORTRAITS.map((p) => (
          <label key={p.id} className="portrait-option" title={p.label}>
            <input type="radio" name="portrait" value={p.id} defaultChecked={current === p.id} />
            <img src={portraitSrc(p.id)} alt="" className="portrait-preview" />
            <span className="sr-only">{p.label}</span>
          </label>
        ))}
        <label className="portrait-option portrait-option-none">
          <input type="radio" name="portrait" value="" defaultChecked={!current} />
          <span className="portrait-preview portrait-initials" aria-hidden="true">AB</span>
          <span>Initials only</span>
        </label>
      </div>
      <label className="button ghost portrait-upload">
        {photo ? 'Upload a different photo' : 'Upload a photo'}
        <input type="file" accept="image/*" className="sr-only" onChange={(e) => void upload(e)} />
      </label>
      {error && <p className="error" role="alert">{error}</p>}
    </div>
  );
}

/**
 * The senior's details, the AAC staff member in charge and their next-of-kin contact, as one set of
 * fields for both adding and editing. Read back with `readResidentForm`.
 */
export function ResidentFields({ resident, timeZone }: { resident?: Resident; timeZone?: string }) {
  const v = resident?.vulnerability;
  const family = resident?.family;
  const { demo, destinations, error } = useSandboxDestinations();
  if (demo && !destinations) {
    return error ? <p className="error" role="alert">{error}</p> : <p className="meta">Loading the test phones…</p>;
  }
  return (
    <>
      <fieldset>
        <legend>Senior</legend>
        {destinations && (
          <p className="meta">Numbers are chosen from the registered test phones, whose holders have agreed to be rung.</p>
        )}
        <div className="field-grid">
          <label>Full name<input name="name" required maxLength={100} defaultValue={resident?.name} /></label>
          <label>Name KopiChat should use<input name="preferredName" required maxLength={50} placeholder="e.g. Auntie Mei Ling" defaultValue={resident?.preferredName} /></label>
          {destinations ? (
            <TestPhoneSelect name="phone" label="Phone number (+65)" current={resident?.phone} required destinations={destinations} />
          ) : (
            <label>Phone number (+65)<input name="phone" type="tel" required placeholder="+65 9123 4567" spellCheck={false} defaultValue={resident?.phone} /></label>
          )}
          <label>
            Daily call time
            <input name="callTime" type="time" step={60} required defaultValue={resident?.callTime ?? '10:00'} aria-describedby="call-time-hint" />
            <span id="call-time-hint" className="hint">{formatCallTimeZone(resident?.timeZone ?? timeZone ?? DEFAULT_TIME_ZONE)} · Set separately for each senior.</span>
          </label>
          <label>
            Language of the calls
            <select name="language" defaultValue="en" disabled aria-describedby="language-hint">
              <option value="en">Singapore English</option>
            </select>
            <span id="language-hint" className="hint">
              KopiChat calls and next-of-kin summaries run in Singapore English (with everyday Singlish understanding).
            </span>
          </label>
        </div>
        <PortraitField current={resident?.portrait} />
      </fieldset>
      <fieldset>
        <legend>Circumstances used for triage ranking</legend>
        <div className="checks">
          <label className="check"><input name="livesAlone" type="checkbox" defaultChecked={v?.livesAlone} />Lives alone</label>
          <label className="check"><input name="hasCloseSupporter" type="checkbox" defaultChecked={v?.hasCloseSupporter} />Has someone nearby</label>
          <label className="check"><input name="needsCare" type="checkbox" defaultChecked={v?.needsCare} />Needs care</label>
        </div>
        <label>
          <span>Ongoing conditions, separated by commas <span className="hint">(optional)</span></span>
          <input name="conditions" placeholder="e.g. hypertension, knee osteoarthritis" defaultValue={v?.chronicConditions.join(', ')} />
        </label>
        <label>
          <span>Household notes <span className="hint">(optional)</span></span>
          <textarea name="householdNotes" rows={2} maxLength={1000} defaultValue={resident?.householdNotes} />
        </label>
      </fieldset>
      <StaffInChargeField resident={resident} />
      <fieldset>
        <legend>Next-of-kin contact (optional)</legend>
        <p className="meta">
          If you add one, enter a name and a mobile number or an email address.
          {resident && ' Empty every field to remove the next-of-kin contact; they will stop getting alerts.'}
        </p>
        <div className="field-grid">
          <label>Next-of-kin name<input name="familyName" maxLength={100} defaultValue={family?.name} /></label>
          <label>Relationship<input name="familyRelationship" maxLength={50} placeholder="Daughter" defaultValue={family?.relationship} /></label>
          {destinations ? (
            <TestPhoneSelect name="familySms" label="Next-of-kin mobile (+65)" current={family?.sms} required={false} destinations={destinations} />
          ) : (
            <label>Next-of-kin mobile (+65)<input name="familySms" type="tel" placeholder="+65 9123 4567" spellCheck={false} defaultValue={family?.sms} /></label>
          )}
          <label>Next-of-kin email<input name="familyEmail" type="email" spellCheck={false} defaultValue={family?.email} /></label>
        </div>
      </fieldset>
    </>
  );
}

/**
 * What `ResidentFields` holds, in the API's shape. Empty optional fields are left out; with
 * `clearing`, as when editing, an empty picture, notes or next-of-kin contact is sent as cleared instead.
 */
export function readResidentForm(form: FormData, { clearing = false }: { clearing?: boolean } = {}) {
  const text = (name: string) => String(form.get(name) ?? '').trim();
  const optional = (key: string, name: string) => (text(name) ? { [key]: text(name) } : {});
  const hasFamily = ['familyName', 'familyRelationship', 'familySms', 'familyEmail'].some((name) => text(name));
  const portrait = text('portrait');
  return {
    name: text('name'),
    preferredName: text('preferredName'),
    phone: text('phone'),
    callTime: text('callTime'),
    ...(clearing ? {} : { language: 'en' as const }),
    vulnerability: {
      livesAlone: form.get('livesAlone') === 'on',
      hasCloseSupporter: form.get('hasCloseSupporter') === 'on',
      needsCare: form.get('needsCare') === 'on',
      chronicConditions: text('conditions') ? text('conditions').split(',').map((s) => s.trim()).filter(Boolean) : [],
    },
    ...(clearing ? { householdNotes: text('householdNotes') } : optional('householdNotes', 'householdNotes')),
    ...(portrait ? { portrait } : clearing ? { portrait: null } : {}),
    ...(clearing ? {} : optional('staffUid', 'staffUid')),
    ...(hasFamily
      ? {
          family: {
            name: text('familyName'),
            ...optional('relationship', 'familyRelationship'),
            ...optional('sms', 'familySms'),
            ...optional('email', 'familyEmail'),
          },
        }
      : clearing ? { family: null } : {}),
  };
}
