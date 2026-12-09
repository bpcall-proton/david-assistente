import { find, withDefaults, type DB } from '../store/index.js';
import { config } from '../config.js';
import { confirmBooking } from './scheduler.js';
import { cancelAppointment, checkAvailability, createAppointment, formatLocal, freeSlots, listAppointments, updateAppointment } from './agenda.js';
import { CREDIT_COST, consumeCredits } from './billing.js';
import { sendAndStore } from './mailbox.js';
import { getSettings } from './settings.js';
import { normalizePhone, sendWhatsapp } from './whatsapp.js';
import { openaiFor } from './openai.js';
import { afterChange, afterDelete } from './google.js';
import { startOutboundCall } from './phone.js';
import type { Channel } from './assistant.js';
import { MEMORY_KINDS, addMemory } from './memory.js';
import { contactForAi, saveContact, searchContacts } from './contacts.js';

type Args = Record<string, any>;

export async function webSearch(db: DB, userId: number, query: string) {
  const s = await getSettings(db, userId);
  const client = openaiFor(s);
  const r = await client.responses.create({
    model: config.searchModel,
    tools: [{ type: 'web_search' }],
    input: `Cerca su internet e rispondi in italiano in modo sintetico (max 120 parole), citando le fonti principali con il nome del sito. Domanda: ${query}`,
  });
  return r.output_text;
}

/** `counterpart`: numero di chi sta chiamando o scrivendo (telefono e WhatsApp). */
export async function runTool(db: DB, userId: number, name: string, args: Args, channel: Channel, counterpart?: string): Promise<unknown> {
  const cost = name === 'web_search' ? CREDIT_COST.web_search : name === 'delegate_task' ? CREDIT_COST.task : CREDIT_COST.tool;
  const free = ['open_panel', 'open_on_device', 'end_call', 'transfer_call', 'find_contact', 'save_contact'].includes(name);
  const [s, paid] = await Promise.all([getSettings(db, userId), free || consumeCredits(db, userId, cost, `Strumento ${name}`)]);
  const tz = s.profile.timezone;
  if (!paid) {
    return { error: 'Crediti AI esauriti: ricarica dalla Pagina Servizio.' };
  }
  const withLocal = <T extends { starts_at: string }>(a: T) => ({ ...a, quando: formatLocal(a.starts_at, tz) });
  switch (name) {
    case 'list_appointments': {
      const from = args.from ? new Date(args.from) : new Date();
      const to = args.to ? new Date(args.to) : new Date(from.getTime() + 7 * 86400000);
      const list = (await listAppointments(db, userId, from, to)).map(withLocal);
      return { totale: list.length, appuntamenti: list, ...(list.length ? {} : { nota: 'Nessun appuntamento in questo periodo.' }) };
    }
    case 'check_availability':
      // Sul web prenota il titolare per sé: l'orario di lavoro vale solo per i clienti al telefono o su WhatsApp.
      if (channel === 'web') return checkAvailability(db, userId, args.starts_at, args.duration_minutes ?? 30, null, null, tz);
      return checkAvailability(db, userId, args.starts_at, args.duration_minutes ?? 30, s.profile.workStart, s.profile.workEnd, tz);
    case 'find_free_slots':
      return (await freeSlots(db, userId, args.date, args.duration_minutes ?? 30, s.profile.workStart, s.profile.workEnd, tz))
        .slice(0, 8)
        .map((iso) => ({ starts_at: iso, quando: formatLocal(iso, tz) }));
    case 'create_appointment': {
      const r = await createAppointment(db, userId, { ...args, source: channel } as any);
      if (!r.ok) return { ...r, conflicts: r.conflicts.map(withLocal) };
      await afterChange(db, userId, r.appointment.id);
      return { ok: true, appuntamento: withLocal(r.appointment), conferma: await confirmBooking(db, r.appointment) };
    }
    case 'update_appointment': {
      const { force: _f, ...patch } = args;
      const r = await updateAppointment(db, userId, Number(args.id), patch);
      if (r.ok) await afterChange(db, userId, r.appointment.id);
      return r.ok ? { ...r, appointment: withLocal(r.appointment) } : r;
    }
    case 'cancel_appointment': {
      const { googleEventId, ...r } = await cancelAppointment(db, userId, Number(args.id));
      if (r.ok) await afterDelete(db, userId, googleEventId);
      return r;
    }
    case 'send_email': {
      try {
        return await sendAndStore(db, userId, { to: args.to, subject: args.subject, body: args.body });
      } catch (e) {
        return { error: (e as Error).message };
      }
    }
    case 'send_whatsapp': {
      try {
        await sendWhatsapp(s, args.to, args.text);
        await db.insert('messages', withDefaults('messages', { user_id: userId, channel: 'whatsapp', direction: 'out', counterpart: normalizePhone(args.to), body: args.text }));
        return { ok: true };
      } catch (e) {
        return { error: (e as Error).message };
      }
    }
    case 'list_messages': {
      return find(db, 'messages', { where: args.channel ? { user_id: userId, channel: args.channel } : { user_id: userId }, order: [['id', 'desc']], limit: 15 });
    }
    case 'web_search':
      try {
        return { risultato: await webSearch(db, userId, String(args.query)) };
      } catch (e) {
        return { error: (e as Error).message };
      }
    case 'remember':
      if (channel !== 'web') return { error: 'La memoria del titolare si aggiorna solo nelle conversazioni con lui.' };
      return { ok: true, nuovo: await addMemory(db, userId, String(args.content), MEMORY_KINDS.includes(args.kind) ? args.kind : 'nota') };
    case 'recall': {
      const words = String(args.query ?? '')
        .toLowerCase()
        .split(/\s+/)
        .filter((w) => w.length > 2);
      const all = (await find<{ id: number; content: string; created_at: string }>(db, 'memories', { where: { user_id: userId }, order: [['id', 'desc']], limit: 200 })).map(
        ({ id, content, created_at }) => ({ id, content, created_at }),
      );
      return all.filter((m) => !words.length || words.some((w) => m.content.toLowerCase().includes(w))).slice(0, 10);
    }
    case 'delegate_task': {
      if (s.engine.mode !== 'pro') return { error: 'Modalità Pro non attiva.' };
      const taskId = await db.insert('tasks', withDefaults('tasks', { user_id: userId, kind: String(args.kind ?? 'analisi'), prompt: String(args.prompt) }));
      return { ok: true, task_id: taskId, nota: 'Compito in lavorazione: il risultato arriverà nel pannello Compiti.' };
    }
    case 'call_contact':
      try {
        return await startOutboundCall(db, userId, String(args.phone), String(args.goal));
      } catch (e) {
        return { error: (e as Error).message };
      }
    case 'find_contact': {
      const found = await searchContacts(db, userId, String(args.query ?? ''), 5);
      return found.length ? { contatti: found.map(contactForAi) } : { nota: 'Nessun contatto in rubrica con questi dati: chiedi il recapito al titolare.' };
    }
    case 'save_contact': {
      // Al telefono e su WhatsApp si aggiorna solo la scheda di chi sta parlando.
      const own = channel !== 'web';
      if (own && !counterpart) return { error: 'Numero del cliente sconosciuto: non posso salvare la scheda.' };
      const input = { name: args.name, phone: own ? counterpart : args.phone, email: args.email, company: args.company, preferences: args.preferences, notes: own ? undefined : args.notes };
      const r = await saveContact(db, userId, input, { mode: 'ai', source: channel });
      return r ? { ok: true, contatto: contactForAi(r.contact) } : { error: 'Serve almeno un numero di telefono o una email.' };
    }
    case 'open_panel':
      return { ok: true };
    case 'open_on_device':
      return { error: 'Si apre solo dall’app o dal browser del titolare durante la conversazione con Sofia.' };
    default:
      return { error: `Strumento sconosciuto: ${name}` };
  }
}
