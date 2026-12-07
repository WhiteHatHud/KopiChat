import type { ReactNode } from 'react';
import { formatSgPhone, isRedactedPhone } from '../format';

/**
 * A number to tap and dial. A masked one (a demo organization) cannot be dialled, so it is shown as
 * text, without the button look that would promise it can.
 */
export function PhoneLink({ phone, className, children }: { phone: string; className?: string; children?: ReactNode }) {
  if (isRedactedPhone(phone)) return <span>{children ? <>{children}: {formatSgPhone(phone)}</> : formatSgPhone(phone)}</span>;
  return <a className={className} href={`tel:${phone}`}>{children ?? formatSgPhone(phone)}</a>;
}
