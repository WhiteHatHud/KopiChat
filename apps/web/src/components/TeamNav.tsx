import { Link, useLocation } from 'react-router';
import { useAccount } from '../account';
import { hasOrgRoleAtLeast } from '../orgs';
import '../styles/accounts.css';

/** The tabs of the team section: who works here, the organization itself, and what they did. */
export function TeamNav() {
  const { pathname } = useLocation();
  const { current } = useAccount();
  const tabs = [
    { to: '/staff/team', label: 'Team' },
    { to: '/staff/organization', label: 'Organization' },
    ...(hasOrgRoleAtLeast(current?.role, 'admin') ? [{ to: '/staff/activity', label: 'Activity' }] : []),
  ];
  return (
    <nav className="subnav" aria-label="Team section">
      {tabs.map((tab) => (
        <Link key={tab.to} to={tab.to} aria-current={pathname === tab.to ? 'page' : undefined}>{tab.label}</Link>
      ))}
    </nav>
  );
}
