import { useEffect, useRef } from 'react';
import companionMarkup from './companion-template.html?raw';
import { mountTIYO } from './appController';

/**
 * The companion layout is mounted from the supplied HTML design reference.
 * React owns the application lifecycle; appController binds all controls and
 * connects the page to the local Flask API.
 */
export default function App() {
  const hostRef = useRef(null);

  useEffect(() => {
    if (!hostRef.current) return undefined;
    const cleanup = mountTIYO(hostRef.current);
    return cleanup;
  }, []);

  return (
    <div
      ref={hostRef}
      className="tiyo-reference-root"
      dangerouslySetInnerHTML={{ __html: companionMarkup }}
    />
  );
}
