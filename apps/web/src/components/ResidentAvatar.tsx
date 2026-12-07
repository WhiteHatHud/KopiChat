import { useState } from 'react';
import { computeAvatarBadge } from '../queue';
import type { Illustration, Photo, Portrait } from '../types';

/** The illustrations AAC care staff can choose from, with accessible text descriptions. */
export const PORTRAITS: { id: Illustration; label: string }[] = [
  { id: 'grandmother-1', label: 'Grandmother with a grey bob, in a lilac traditional blouse' },
  { id: 'grandmother-2', label: 'Grandmother with white curls and glasses, knitting' },
  { id: 'grandmother-3', label: 'Grandmother in a red beret and brown coat' },
  { id: 'grandmother-4', label: 'Grandmother with grey curls and glasses, holding a cat' },
  { id: 'grandmother-5', label: 'Grandmother in an orange headscarf and earrings' },
  { id: 'grandfather-1', label: 'Grandfather in a flat cap and navy jacket' },
  { id: 'grandfather-2', label: 'Grandfather with grey hair and a green cardigan, with a cane' },
  { id: 'grandfather-3', label: 'Grandfather in a bucket hat, with a backpack' },
  { id: 'grandfather-4', label: 'Grandfather with a white beard and glasses, with a cup of kopi' },
  { id: 'grandfather-5', label: 'Grandfather with a grey beard, in a hooded jacket' },
];

export const isPhoto = (portrait: Portrait): portrait is Photo => portrait.startsWith('data:image/');

export const portraitSrc = (portrait: Portrait) => (isPhoto(portrait) ? portrait : `/avatars/${portrait}.png`);

export function ResidentAvatar({ id, name, portrait }: { id: string; name: string; portrait?: Portrait | null | undefined }) {
  const { initials, color } = computeAvatarBadge(id, name);
  const [missing, setMissing] = useState<string | null>(null);
  const src = portrait ? portraitSrc(portrait) : null;
  if (src && missing !== src) {
    return (
      <span className={`resident-avatar avatar-${color} has-portrait`} aria-hidden="true">
        <img src={src} alt="" loading="lazy" decoding="async" onError={() => setMissing(src)} />
      </span>
    );
  }
  return <span className={`resident-avatar avatar-${color}`} aria-hidden="true">{initials}</span>;
}
