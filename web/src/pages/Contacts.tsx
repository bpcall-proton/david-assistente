import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { RELOAD_EVENT } from '../assistant/AssistantContext';
import { api, cached, dt, isNative } from '../lib/api';
import { parseContactsFile, readPhoneContacts, type ImportedContact } from '../lib/contactsImport';

interface Contact {
  id: number;
  name: string | null;
  phone: string | null;
  email: string | null;
  company: string | null;
  preferences: string | null;
  notes: string | null;
  source: string;
  last_contact_at: string | null;
}
interface Card {
  contact: Contact;
  appointments: { id: number; title: string; starts_at: string }[];
  messages: { id: number; direction: string; body: string; created_at: string }[];
  calls: { id: number; direction: string; started_at: string; seconds: number; summary: string | null }[];
}
type Form = Record<'name' | 'phone' | 'email' | 'company' | 'preferences' | 'notes', string>;

const EMPTY: Form = { name: '', phone: '', email: '', company: '', preferences: '', notes: '' };
const SOURCES: Record<string, string> = { manuale: 'inserito a mano', agenda: 'da una prenotazione', telefono: 'da una telefonata', whatsapp: 'da WhatsApp', web: 'da Sofia', rubrica: 'dalla rubrica importata' };
const label = (c: Pick<Contact, 'name' | 'phone' | 'email'>) => c.name || (c.phone ? `+${c.phone}` : c.email) || 'Senza nome';
const toForm = (c: Contact): Form => ({ name: c.name ?? '', phone: c.phone ? `+${c.phone}` : '', email: c.email ?? '', company: c.company ?? '', preferences: c.preferences ?? '', notes: c.notes ?? '' });

/** Rubrica clienti: Sofia la riempie da chiamate, WhatsApp e prenotazioni e la usa per riconoscere chi chiama. */
export default function Contacts() {
  const [params, setParams] = useSearchParams();
  const [all, setAll] = useState<Contact[]>(() => cached<Contact[]>('/contacts') ?? []);
  const [q, setQ] = useState('');
  const [sel, setSel] = useState<number | 'new' | null>(null);
  const [card, setCard] = useState<Card | null>(null);
  const [form, setForm] = useState<Form>(EMPTY);
  const [msg, setMsg] = useState('');
  const [err, setErr] = useState('');
  const file = useRef<HTMLInputElement>(null);

  const load = useCallback(() => api<Contact[]>('/contacts').then(setAll).catch(() => undefined), []);
  useEffect(() => {
    void load();
    addEventListener(RELOAD_EVENT, load);
    return () => removeEventListener(RELOAD_EVENT, load);
  }, [load]);

  const open = useCallback(async (id: number) => {
    setErr('');
    setMsg('');
    setSel(id);
    try {
      const c = await api<Card>(`/contacts/${id}`);
      setCard(c);
      setForm(toForm(c.contact));
    } catch (e) {
      setErr((e as Error).message);
    }
  }, []);

  // Dalla chat WhatsApp: /contatti?tel=39333... apre la scheda di quel numero (o una nuova già compilata).
  const tel = params.get('tel');
  useEffect(() => {
    if (!tel) return;
    void api<Contact[]>(`/contacts?q=${encodeURIComponent(tel)}`).then((r) => {
      const hit = r.find((c) => c.phone && (c.phone.endsWith(tel.slice(-9)) || tel.endsWith(c.phone.slice(-9))));
      if (hit) void open(hit.id);
      else {
        setSel('new');
        setCard(null);
        setForm({ ...EMPTY, phone: `+${tel}`, name: params.get('nome') ?? '' });
      }
      setParams({}, { replace: true });
    });
  }, [tel, params, setParams, open]);

  const create = () => {
    setSel('new');
    setCard(null);
    setForm(EMPTY);
    setErr('');
    setMsg('');
  };

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setErr('');
    try {
      const c = await api<Contact>(sel === 'new' ? '/contacts' : `/contacts/${sel}`, { method: sel === 'new' ? 'POST' : 'PATCH', body: form });
      await load();
      await open(c.id);
      setMsg('Scheda salvata');
    } catch (e2) {
      setErr((e2 as Error).message);
    }
  };

  const remove = async () => {
    if (typeof sel !== 'number' || !confirm(`Eliminare ${label(card?.contact ?? { name: form.name, phone: null, email: null })} dalla rubrica?`)) return;
    await api(`/contacts/${sel}`, { method: 'DELETE' });
    setSel(null);
    setCard(null);
    void load();
  };

  const importFile = async (f: File) => {
    setErr('');
    setMsg('');
    const list = parseContactsFile(f.name, await f.text());
    if (!list.length) return setErr('Nel file non ho trovato contatti con nome e telefono o email.');
    await importList(list);
  };

  const importPhone = async () => {
    setErr('');
    setMsg('');
    try {
      const list = await readPhoneContacts();
      if (!list) return setErr('Senza il permesso ai contatti non posso leggere la rubrica. Puoi concederlo in Impostazioni del telefono → App → David → Autorizzazioni.');
      if (!list.length) return setErr('Nella rubrica del telefono non ho trovato contatti con telefono o email.');
      await importList(list);
    } catch (e) {
      setErr((e as Error).message);
    }
  };

  const importList = async (list: ImportedContact[]) => {
    if (!confirm(`Importare ${list.length} contatti nella rubrica di Sofia? Quelli già presenti vengono completati, non duplicati.`)) return;
    try {
      const r = await api<{ created: number; updated: number; skipped: number }>('/contacts/import', { body: { contacts: list.slice(0, 5000) } });
      setMsg(`Importati ${r.created} nuovi contatti, ${r.updated} aggiornati${r.skipped ? `, ${r.skipped} scartati` : ''}.`);
      void load();
    } catch (e) {
      setErr((e as Error).message);
    }
  };

  const s = q.trim().toLowerCase();
  const digits = s.replace(/\D/g, '');
  const list = all.filter(
    (c) => !s || [c.name, c.email, c.company].some((v) => v?.toLowerCase().includes(s)) || (digits.length >= 3 && Boolean(c.phone?.includes(digits.replace(/^0+/, '')))),
  );
  const set = (k: keyof Form) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => setForm((f) => ({ ...f, [k]: e.target.value }));

  return (
    <div className={`wa contacts ${sel !== null ? 'wa-open' : ''}`}>
      <aside className="wa-list">
        <div className="wa-list-head">
          <h1>Contatti</h1>
          <span>
            {isNative && (
              <>
                <button className="btn-ghost" onClick={() => void importPhone()} title="Importa i contatti della rubrica di questo telefono">
                  Dal telefono
                </button>{' '}
              </>
            )}
            <button className="btn-ghost" onClick={() => file.current?.click()} title="Importa la rubrica esportata dal telefono o da Google (.vcf o .csv)">
              Importa
            </button>{' '}
            <button className="btn-ghost" onClick={create}>
              + Nuovo
            </button>
          </span>
        </div>
        <input
          ref={file}
          type="file"
          accept=".vcf,.csv,text/vcard,text/csv"
          hidden
          onChange={(e) => {
            const f = e.target.files?.[0];
            e.target.value = '';
            if (f) void importFile(f);
          }}
        />
        <input placeholder="Cerca per nome, numero o email" value={q} onChange={(e) => setQ(e.target.value)} />
        {sel === null && msg && <div className="note">{msg}</div>}
        {sel === null && err && <div className="alert">{err}</div>}
        {list.map((c) => (
          <button key={c.id} className={`wa-chat ${sel === c.id ? 'sel' : ''}`} onClick={() => void open(c.id)}>
            <span className="avatar-dot">{label(c).replace('+', '').charAt(0).toUpperCase()}</span>
            <span className="wa-chat-main">
              <b>{label(c)}</b>
              <span className="muted">{[c.phone && c.name ? `+${c.phone}` : '', c.email && (c.name || c.phone) ? c.email : '', c.company].filter(Boolean).join(' · ')}</span>
            </span>
            {c.last_contact_at && <span className="wa-chat-meta muted">{dt(c.last_contact_at)}</span>}
          </button>
        ))}
        {!list.length && <p className="muted">{all.length ? 'Nessun contatto trovato.' : 'Nessun contatto. Sofia aggiunge qui chi chiama, scrive su WhatsApp o prenota.'}</p>}
      </aside>
      <section className="wa-thread contact-card">
        {sel === null ? (
          <div className="empty muted">Seleziona un contatto</div>
        ) : (
          <>
            <header className="wa-thread-head">
              <button className="icon-btn wa-back" onClick={() => setSel(null)}>
                ‹
              </button>
              <b>{sel === 'new' ? 'Nuovo contatto' : label(card?.contact ?? { name: form.name, phone: null, email: null })}</b>
              {card && <span className="muted">{SOURCES[card.contact.source] ?? card.contact.source}</span>}
            </header>
            <div className="contact-body">
              <form className="contact-form" onSubmit={save}>
                <label>
                  Nome e cognome
                  <input value={form.name} onChange={set('name')} />
                </label>
                <label>
                  Telefono
                  <input value={form.phone} onChange={set('phone')} type="tel" placeholder="+39 333 1234567" />
                </label>
                <label>
                  Email
                  <input value={form.email} onChange={set('email')} type="email" />
                </label>
                <label>
                  Azienda
                  <input value={form.company} onChange={set('company')} />
                </label>
                <label className="wide">
                  Preferenze
                  <textarea value={form.preferences} onChange={set('preferences')} rows={3} placeholder="Es. tavolo all'aperto, allergico ai crostacei, preferisce la mattina" />
                </label>
                <label className="wide">
                  Note (solo per te e Sofia)
                  <textarea value={form.notes} onChange={set('notes')} rows={3} />
                </label>
                {err && <div className="alert wide">{err}</div>}
                {msg && <div className="note wide">{msg}</div>}
                <div className="wide row">
                  <button className="btn">Salva</button>
                  {card?.contact.phone && (
                    <Link className="btn-ghost" to={`/whatsapp?tel=${card.contact.phone}`}>
                      WhatsApp
                    </Link>
                  )}
                  {card?.contact.email && (
                    <a className="btn-ghost" href={`mailto:${card.contact.email}`}>
                      Email
                    </a>
                  )}
                  {typeof sel === 'number' && (
                    <button type="button" className="btn-danger" onClick={() => void remove()}>
                      Elimina
                    </button>
                  )}
                </div>
              </form>
              {card && (
                <div className="contact-history">
                  <h3>Appuntamenti</h3>
                  {card.appointments.length ? (
                    <ul className="list">
                      {card.appointments.map((a) => (
                        <li key={a.id}>
                          <b>{a.title}</b> <span className="muted">{dt(a.starts_at)}</span>
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className="muted">Nessun appuntamento.</p>
                  )}
                  <h3>Telefonate</h3>
                  {card.calls.length ? (
                    <ul className="list">
                      {card.calls.map((k) => (
                        <li key={k.id}>
                          {k.direction === 'out' ? '↗ In uscita' : '↙ In arrivo'} <span className="muted">{dt(k.started_at)}</span>
                          {k.summary && <div className="muted">{k.summary}</div>}
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className="muted">Nessuna telefonata.</p>
                  )}
                  <h3>WhatsApp</h3>
                  {card.messages.length ? (
                    <ul className="list">
                      {card.messages.map((m) => (
                        <li key={m.id}>
                          {m.direction === 'out' ? '✓ ' : ''}
                          {m.body.slice(0, 160)} <span className="muted">{dt(m.created_at)}</span>
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className="muted">Nessun messaggio.</p>
                  )}
                </div>
              )}
            </div>
          </>
        )}
      </section>
    </div>
  );
}
