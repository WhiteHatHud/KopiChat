// Import only the browser-safe PDPA notice and retention limit, not server utilities.
import { PDPA_PRIVACY_NOTICE } from '../../../packages/core/src/pdpaNotice';

export {
  PDPA_PRIVACY_NOTICE,
  hasRecordedConsent,
  type CallConsent,
  type ConsentWithdrawal,
} from '../../../packages/core/src/pdpaNotice';
export { MAX_CALL_MEDIA_RETENTION_DAYS } from '../../../packages/core/src/mediaRetention';

export interface PrivacyNoticeText {
  version: string;
  title: string;
  introduction: string;
  sections: readonly { title: string; paragraphs: readonly string[] }[];
}

/** Returns KopiChat's Singapore PDPA privacy notice for display. Consent records `PDPA_PRIVACY_NOTICE.version`. */
export function getPdpaNotice(): PrivacyNoticeText {
  return PDPA_PRIVACY_NOTICE;
}
