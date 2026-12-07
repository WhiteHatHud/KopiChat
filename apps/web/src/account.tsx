import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ORG_UNAVAILABLE_EVENT, requestJson, SESSION_REVOKED_EVENT, setSelectedOrgId } from './api';
import { useStaffSession } from './auth';
import { buildOrgStorageKey, filterActiveMemberships, selectPreferredOrg, type Me, type MembershipSummary } from './orgs';

interface AccountState {
  me: Me | null;
  loading: boolean;
  error: string;
  /** The organization staff pages act for; null until the account belongs to one it can use. */
  current: MembershipSummary | null;
  /** Organizations the account can switch between. */
  usable: MembershipSummary[];
  switchOrg: (orgId: string) => void;
  refresh: (prefer?: string) => Promise<Me | null>;
}

const Ctx = createContext<AccountState | null>(null);

/**
 * Who the signed-in staff account is to KopiChat: its Active Ageing Centres / organizations,
 * the one it is acting for, and pending invitations.
 */
export function AccountProvider({ children }: { children: ReactNode }) {
  const { user, token, signOut } = useStaffSession();
  const uid = user?.uid ?? null;
  const [me, setMe] = useState<Me | null>(null);
  const [current, setCurrent] = useState<MembershipSummary | null>(null);
  const [error, setError] = useState('');
  const loaded = useRef(false);
  const acting = useRef<string | null>(null);

  const refresh = useCallback(async (prefer?: string): Promise<Me | null> => {
    if (!uid) return null;
    try {
      const next = await requestJson<Me>('/api/me', await token());
      const chosen = selectPreferredOrg(next.memberships, prefer, acting.current, window.localStorage.getItem(buildOrgStorageKey(uid)));
      if (prefer && chosen?.orgId === prefer) window.localStorage.setItem(buildOrgStorageKey(uid), prefer);
      setSelectedOrgId(chosen?.orgId ?? null);
      acting.current = chosen?.orgId ?? null;
      loaded.current = true;
      setMe(next);
      setCurrent(chosen);
      setError('');
      return next;
    } catch (err) {
      if (!loaded.current) setError(err instanceof Error ? err.message : 'Could not load your account');
      return null;
    }
  }, [uid, token]);

  useEffect(() => {
    loaded.current = false;
    acting.current = null;
    setMe(null);
    setCurrent(null);
    setError('');
    setSelectedOrgId(null);
    if (uid) void refresh();
  }, [uid, refresh]);

  useEffect(() => {
    const onRevoked = () => void signOut();
    window.addEventListener(SESSION_REVOKED_EVENT, onRevoked);
    return () => window.removeEventListener(SESSION_REVOKED_EVENT, onRevoked);
  }, [signOut]);

  useEffect(() => {
    const onUnavailable = () => void refresh();
    window.addEventListener(ORG_UNAVAILABLE_EVENT, onUnavailable);
    return () => window.removeEventListener(ORG_UNAVAILABLE_EVENT, onUnavailable);
  }, [refresh]);

  const switchOrg = useCallback(
    (orgId: string) => {
      const next = me ? filterActiveMemberships(me.memberships).find((m) => m.orgId === orgId) : undefined;
      if (!next || !uid) return;
      window.localStorage.setItem(buildOrgStorageKey(uid), orgId);
      setSelectedOrgId(orgId);
      acting.current = orgId;
      setCurrent(next);
    },
    [me, uid],
  );

  const value = useMemo<AccountState>(
    () => ({
      me,
      loading: Boolean(uid) && !me && !error,
      error,
      current,
      usable: me ? filterActiveMemberships(me.memberships) : [],
      switchOrg,
      refresh,
    }),
    [me, uid, error, current, switchOrg, refresh],
  );
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useAccount(): AccountState {
  const value = useContext(Ctx);
  if (!value) throw new Error('AccountProvider is missing');
  return value;
}
