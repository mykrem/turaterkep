import { useEffect, useState } from 'react';

type InstallEvent = Event & { prompt: () => Promise<void>; userChoice: Promise<{ outcome: string }> };
const DISMISSED_KEY = 'turaterkep-install-dismissed';
let pendingEvent: InstallEvent | null = null;

// Registered at module load: the event can fire before React mounts.
window.addEventListener('beforeinstallprompt', event => {
  event.preventDefault();
  pendingEvent = event as InstallEvent;
  window.dispatchEvent(new Event('turaterkep-installable'));
});

export default function InstallPrompt() {
  const [event, setEvent] = useState(pendingEvent);
  const [dismissed, setDismissed] = useState(() => localStorage.getItem(DISMISSED_KEY) === '1');
  useEffect(() => {
    const update = () => setEvent(pendingEvent);
    const installed = () => { pendingEvent = null; setEvent(null); };
    update();
    window.addEventListener('turaterkep-installable', update);
    window.addEventListener('appinstalled', installed);
    return () => {
      window.removeEventListener('turaterkep-installable', update);
      window.removeEventListener('appinstalled', installed);
    };
  }, []);

  const standalone = matchMedia('(display-mode: standalone)').matches || (navigator as { standalone?: boolean }).standalone === true;
  const ios = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  // The HTTPS warning uses its own dismissal scope: it must not hide a later install offer.
  if (standalone || (window.isSecureContext && (dismissed || (!event && !ios)))) return null;

  async function install() {
    if (!event) return;
    await event.prompt();
    await event.userChoice;
    pendingEvent = null;
    setEvent(null);
  }

  return <div className="install-banner" role="region" aria-label="Alkalmazás telepítése">
    <img src="/icons/icon-192.png" alt="" width="40" height="40" />
    <span>{!window.isSecureContext
      ? 'Az alkalmazás telepítéséhez, a GPS-hez és az offline induláshoz HTTPS-címen kell megnyitni az oldalt.'
      : event ? 'Telepítsd a Túratérképet alkalmazásként!'
        : 'Telepítés: Megosztás gomb → Főképernyőhöz adás.'}</span>
    {event && <button className="download-link" onClick={() => void install()}>Telepítés</button>}
    {window.isSecureContext && <button className="text-button" aria-label="Telepítési ajánlat bezárása" onClick={() => { localStorage.setItem(DISMISSED_KEY, '1'); setDismissed(true); }}>×</button>}
  </div>;
}
