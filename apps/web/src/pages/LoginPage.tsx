import { Link, Navigate, useLocation } from 'react-router';
import { useAuth } from '../auth';
import { SignInCard } from '../components/SignInCard';
import { Loading } from '../components/States';
import { resolvePostSignInPath } from '../signin';
import { usePageTitle } from '../title';

export function LoginPage() {
  usePageTitle('Staff sign in');
  const { user, role, ready } = useAuth();
  const location = useLocation();
  const from = (location.state as { from?: string } | null)?.from;
  if (!ready) return <Loading />;
  const onward = resolvePostSignInPath('staff', role, from);
  if (user && onward) return <Navigate to={onward} replace />;

  return (
    <SignInCard
      title="AAC care staff sign in"
      intro="Use the work email your Active Ageing Centre invited, or the one you set it up with."
      notice="New to KopiChat? Continue with Google, or email yourself a sign-in link, to create an account. You can then set up your Active Ageing Centre or join one you were invited to."
      footer={<p className="meta">Next-of-kin? <Link to="/family/login">Sign in here</Link>.</p>}
    />
  );
}
