import { useEffect } from 'react';

export const formatPageTitle = (title?: string) => (title ? `${title} · KopiChat` : 'KopiChat');

/** Each screen names itself, so browser tabs and history tell staff which case or senior they hold. */
export function usePageTitle(title?: string) {
  useEffect(() => {
    document.title = formatPageTitle(title);
  }, [title]);
}
