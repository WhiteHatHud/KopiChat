export const formatCallTimeZone = (timeZone: string): string =>
  timeZone === 'Asia/Singapore' ? 'Singapore time (SGT)' : timeZone.replaceAll('_', ' ');
