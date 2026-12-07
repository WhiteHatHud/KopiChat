import { Link, Navigate } from 'react-router';
import { useAuth } from '../auth';
import { SignInCard } from '../components/SignInCard';
import { Loading } from '../components/States';
import { resolvePostSignInPath } from '../signin';
import { usePageTitle } from '../title';

export function FamilyLoginPage() {
  usePageTitle('Next-of-kin sign in');
  const { user, role, ready } = useAuth();
  if (!ready) return <Loading />;
  const onward = resolvePostSignInPath('family', role);
  if (user && onward) return <Navigate to={onward} replace />;

  return (
    <SignInCard
      title="Next-of-kin sign in"
      intro="Use the email address your senior's Active Ageing Centre care team has on record for you."
      notice={user ? 'You are signed in as AAC care staff. Signing in here replaces that session.' : undefined}
      footer={<p className="meta">AAC care staff? <Link to="/staff/login">Sign in here</Link>.</p>}
    />
  );
}
