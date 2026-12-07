import { getPdpaNotice } from '../privacy';

/** Full Singapore PDPA details are available at AAC enrollment and publicly, without a spoken recital. */
export function PrivacyNotice() {
  const notice = getPdpaNotice();
  return (
    <div className="stack privacy-notice">
      <p>{notice.introduction}</p>
      {notice.sections.map((section) => (
        <section key={section.title}>
          <h2>{section.title}</h2>
          {section.paragraphs.map((paragraph) => <p key={paragraph}>{paragraph}</p>)}
        </section>
      ))}
      <p className="meta">Notice version {notice.version}</p>
    </div>
  );
}
