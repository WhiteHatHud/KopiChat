import { Link } from 'react-router';
import { getPdpaNotice } from '../privacy';
import { PrivacyNotice } from '../components/PrivacyNotice';
import { usePageTitle } from '../title';

export function PrivacyPage() {
  const { title } = getPdpaNotice();
  usePageTitle(title);
  return (
    <article className="card stack narrow centered">
      <h1>{title}</h1>
      <PrivacyNotice />
      <p className="back-link"><Link to="/"><span aria-hidden="true">← </span>Return to KopiChat</Link></p>
    </article>
  );
}
