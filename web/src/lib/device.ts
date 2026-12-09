import { AppLauncher } from '@capacitor/app-launcher';
import { isNative } from './api';

export interface DeviceAction {
  action?: string;
  to?: string;
  text?: string;
  subject?: string;
  query?: string;
}

const digits = (n = '') => n.replace(/[^\d+]/g, '').replace(/^00/, '+');
const q = encodeURIComponent;

/** Link che apre l'app giusta del telefono (o del computer) già compilata. */
export function deviceUrl(a: DeviceAction): string | null {
  switch (a.action) {
    case 'call':
      return a.to ? `tel:${digits(a.to)}` : null;
    case 'sms':
      return a.to ? `sms:${digits(a.to)}${a.text ? `?body=${q(a.text)}` : ''}` : null;
    case 'whatsapp':
      return `https://wa.me/${digits(a.to).replace('+', '')}${a.text ? `?text=${q(a.text)}` : ''}`;
    case 'email':
      return `mailto:${a.to ?? ''}?subject=${q(a.subject ?? '')}&body=${q(a.text ?? '')}`;
    case 'maps':
      return a.query ? `https://www.google.com/maps/search/?api=1&query=${q(a.query)}` : null;
    case 'web':
      return a.query ? (/^https?:\/\//.test(a.query) ? a.query : `https://www.google.com/search?q=${q(a.query)}`) : null;
    default:
      return null;
  }
}

export async function openOnDevice(a: DeviceAction) {
  const url = deviceUrl(a);
  if (!url) return { error: 'Mancano i dati per aprire l’app (numero, indirizzo o ricerca).' };
  try {
    if (isNative) await AppLauncher.openUrl({ url });
    else if (url.startsWith('http')) {
      const w = window.open(url, '_blank');
      if (w) w.opener = null;
      else return { error: 'Il browser ha bloccato la nuova finestra: il titolare deve consentire i popup.' };
    } else {
      // tel:, sms:, mailto: aprono l'app senza lasciare la pagina (la conversazione resta attiva).
      const link = document.createElement('a');
      link.href = url;
      link.click();
    }
    return { ok: true, nota: 'App aperta e già compilata sul dispositivo del titolare: deve solo toccare Invia o Chiama.' };
  } catch (e) {
    return { error: `Non riesco ad aprire l’app: ${(e as Error).message}` };
  }
}
