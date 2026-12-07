/** Singapore English locale and default time zone for KopiChat web views. */
export const APP_LOCALE = 'en-SG';
export const DEFAULT_TIME_ZONE = 'Asia/Singapore';

if (typeof document !== 'undefined') document.documentElement.lang = APP_LOCALE;

/** For `Intl` and `toLocale*`, so dates and times consistently follow Singapore English conventions. */
export function getDateLocale(): string {
  return APP_LOCALE;
}
