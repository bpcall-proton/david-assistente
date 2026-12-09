import { find, withDefaults, type DB, type Row } from '../store/index.js';

export interface Contact {
  id: number;
  user_id: number;
  name: string | null;
  phone: string | null;
  email: string | null;
  company: string | null;
  preferences: string | null;
  notes: string | null;
  source: string;
  last_contact_at: string | null;
  created_at: string;
  updated_at: string | null;
}

export type ContactInput = Partial<Record<'name' | 'phone' | 'email' | 'company' | 'preferences' | 'notes', string | null>>;

/**
 * Come aggiornare una scheda già esistente:
 * - `auto` (prenotazioni, chiamate, rubrica importata): riempie solo i campi vuoti;
 * - `ai` (Sofia): sostituisce i dati che riceve, aggiunge preferenze e note;
 * - `manual` (il titolare nella pagina Contatti): scrive esattamente i campi inviati.
 */
export type SaveMode = 'auto' | 'ai' | 'manual';

const digits = (n: string) => n.replace(/\D/g, '').replace(/^00/, '');
/** Stesso numero, con o senza prefisso internazionale (al massimo 3 cifre in più) e con o senza lo 0 nazionale (07700… = +447700…). */
export const samePhone = (a: string, b: string) => {
  const [x, y] = [digits(a), digits(b)].sort((p, q) => p.length - q.length);
  if (x.length < 8 || y.length - x.length > 3) return false;
  if (y.endsWith(x)) return true;
  // Lo 0 nazionale cade solo dopo un prefisso estero di 2-3 cifre (+44, +33…); in Italia (+39) lo 0 resta.
  const local = x.replace(/^0/, '');
  const country = y.slice(0, y.length - local.length);
  return local !== x && y.endsWith(local) && country.length >= 2 && country !== '39';
};
const cleanPhone = (p?: string | null) => {
  const d = p ? digits(p) : '';
  return d.length >= 6 ? d : null;
};
const cleanEmail = (e?: string | null) => {
  const v = e?.trim().toLowerCase();
  return v && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v) ? v : null;
};
const clean = (v?: string | null) => v?.trim() || null;
const label = (c: Contact) => (c.name || c.phone || c.email || '').toLowerCase();

export async function listContacts(db: DB, userId: number) {
  return (await find<Contact>(db, 'contacts', { where: { user_id: userId } })).sort((a, b) => label(a).localeCompare(label(b), 'it'));
}

export async function searchContacts(db: DB, userId: number, query: string, limit = 200) {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const all = await listContacts(db, userId);
  const hit = (c: Contact, w: string) => {
    const d = w.replace(/\D/g, '');
    return [c.name, c.email, c.company].some((v) => v?.toLowerCase().includes(w)) || (d.length >= 3 && Boolean(c.phone?.includes(d.replace(/^0+/, ''))));
  };
  return all.filter((c) => words.every((w) => hit(c, w))).slice(0, limit);
}

const match = (all: Contact[], phone: string | null, email: string | null) =>
  (phone ? all.find((c) => c.phone && samePhone(c.phone, phone)) : undefined) ?? (email ? all.find((c) => c.email === email) : undefined);

export async function findContact(db: DB, userId: number, by: { phone?: string | null; email?: string | null }) {
  return match(await find<Contact>(db, 'contacts', { where: { user_id: userId } }), cleanPhone(by.phone), cleanEmail(by.email));
}

export async function getContact(db: DB, userId: number, id: number) {
  const c = (await db.get('contacts', id)) as Contact | undefined;
  return c?.user_id === userId ? c : undefined;
}

const append = (cur: string | null, add: string | null) => (!add ? cur : !cur ? add : cur.toLowerCase().includes(add.toLowerCase()) ? cur : `${cur}\n${add}`);

function patchFor(cur: Contact, input: ContactInput, mode: SaveMode): Row {
  const v = { name: clean(input.name), phone: cleanPhone(input.phone), email: cleanEmail(input.email), company: clean(input.company), preferences: clean(input.preferences), notes: clean(input.notes) };
  const patch: Row = {};
  for (const f of ['name', 'phone', 'email', 'company'] as const) {
    if (input[f] === undefined) continue;
    if (mode === 'manual') {
      if (f === 'phone' && input.phone?.trim() && !v.phone) throw new Error('Numero di telefono non valido');
      if (f === 'email' && input.email?.trim() && !v.email) throw new Error('Email non valida');
      patch[f] = v[f];
    } else if (v[f] && (mode === 'ai' || !cur[f])) patch[f] = v[f];
  }
  for (const f of ['preferences', 'notes'] as const) {
    if (input[f] === undefined) continue;
    patch[f] = mode === 'manual' ? v[f] : append(cur[f], v[f]);
  }
  return patch;
}

/** Crea la scheda o aggiorna quella con lo stesso numero (o la stessa email). */
export async function saveContact(
  db: DB,
  userId: number,
  input: ContactInput,
  opts: { mode: SaveMode; source?: string; id?: number; touch?: boolean; all?: Contact[] },
): Promise<{ contact: Contact; created: boolean } | undefined> {
  const now = new Date().toISOString();
  const all = opts.all ?? (opts.id ? [] : await find<Contact>(db, 'contacts', { where: { user_id: userId } }));
  const cur = opts.id ? await getContact(db, userId, opts.id) : match(all, cleanPhone(input.phone), cleanEmail(input.email));
  if (opts.id && !cur) return undefined;
  if (!cur) {
    const blank = { id: 0, name: null, phone: null, email: null, company: null, preferences: null, notes: null } as unknown as Contact;
    const row = patchFor(blank, input, opts.mode === 'manual' ? 'manual' : 'ai');
    if (!row.phone && !row.email && !(opts.mode === 'manual' && row.name)) return undefined;
    const contact = withDefaults('contacts', { ...row, user_id: userId, source: opts.source ?? 'manuale', last_contact_at: opts.touch ? now : null, updated_at: now }) as Contact;
    contact.id = await db.insert('contacts', contact);
    all.push(contact);
    return { contact, created: true };
  }
  const patch = patchFor(cur, input, opts.mode);
  if (opts.touch) patch.last_contact_at = now;
  if (Object.keys(patch).length) {
    patch.updated_at = now;
    await db.update('contacts', cur.id, patch);
    Object.assign(cur, patch);
  }
  return { contact: cur, created: false };
}

/** Rubrica del telefono o file vCard/CSV: aggiunge i nuovi contatti e completa quelli già presenti, senza doppioni. */
export async function importContacts(db: DB, userId: number, list: ContactInput[]) {
  const all = await find<Contact>(db, 'contacts', { where: { user_id: userId } });
  const out = { created: 0, updated: 0, skipped: 0 };
  for (const c of list) {
    const r = clean(c.name) ? await saveContact(db, userId, c, { mode: 'auto', source: 'rubrica', all }) : undefined;
    if (!r) out.skipped++;
    else if (r.created) out.created++;
    else out.updated++;
  }
  return out;
}

/** Scheda cliente: dati, appuntamenti, messaggi WhatsApp e chiamate con quel numero o quella email. */
export async function contactCard(db: DB, userId: number, id: number) {
  const c = await getContact(db, userId, id);
  if (!c) return undefined;
  const byPhone = (n: unknown) => Boolean(c.phone && typeof n === 'string' && samePhone(n, c.phone));
  const [appointments, messages, calls] = await Promise.all([
    find<Row>(db, 'appointments', {
      where: { user_id: userId },
      filter: (a) => byPhone(a.contact_phone) || Boolean(c.email && a.contact_email?.toLowerCase() === c.email),
      order: [['starts_at', 'desc']],
      limit: 20,
    }),
    c.phone ? find<Row>(db, 'messages', { where: { user_id: userId, channel: 'whatsapp' }, filter: (m) => byPhone(m.counterpart), order: [['id', 'desc']], limit: 20 }) : [],
    c.phone ? find<Row>(db, 'calls', { where: { user_id: userId }, filter: (k) => byPhone(k.caller) || byPhone(k.callee), order: [['id', 'desc']], limit: 20 }) : [],
  ]);
  return {
    contact: c,
    appointments: appointments.map(({ id: aid, title, starts_at, ends_at, all_day, notes }) => ({ id: aid, title, starts_at, ends_at, all_day, notes })),
    messages: messages.map(({ id: mid, direction, body, created_at }) => ({ id: mid, direction, body, created_at })),
    calls: calls.map(({ id: kid, direction, started_at, seconds, summary }) => ({ id: kid, direction, started_at, seconds, summary })),
  };
}

export async function deleteContact(db: DB, userId: number, id: number) {
  if (await getContact(db, userId, id)) await db.remove('contacts', id);
  return { ok: true };
}

/** Per gli strumenti di Sofia: solo i campi utili. */
export const contactForAi = ({ id, name, phone, email, company, preferences, notes }: Contact) => ({ id, name, phone: phone ? `+${phone}` : null, email, company, preferences, notes });
