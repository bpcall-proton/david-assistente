import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { randomUUID } from 'node:crypto';
import Stripe from 'stripe';
import { z } from 'zod';
import { find, kvDelete, kvGet, kvSet, type DB } from '../store/index.js';
import { config } from '../config.js';
import OpenAI from 'openai';
import { buildInstructions, buildLiveInstructions, liveToolsFor, realtimeAudioInput, toolsFor } from '../services/assistant.js';
import { cancelAppointment, createAppointment, listAppointments, updateAppointment } from '../services/agenda.js';
import { afterChange, afterDelete, authUrl, disconnectGoogle, googleAvailable, syncCalendar } from '../services/google.js';
import { backupNow, disconnectDrive, listBackups, restoreBackup } from '../services/drive.js';
import { getEmail, imapConfig, listEmails, markSeen, sendAndStore, syncMailbox, type Folder } from '../services/mailbox.js';
import { chatMessages, listChats, sendChatMessage, sendWhatsapp, whatsappConfigured } from '../services/whatsapp.js';
import {
  PACKS,
  activatePlan,
  applyPack,
  applyTopup,
  canUseVoice,
  consumeMinutes,
  getPricing,
  getSubscription,
  minutesFor,
  salePriceFor,
  type Plan,
  type RealtimeUsage,
} from '../services/billing.js';
import { openaiFor, openaiKeyFor, voiceFor } from '../services/openai.js';
import { mailerConfigured, sendMail } from '../services/mailer.js';
import { getPublicSettings, getSettings, saveSettings } from '../services/settings.js';
import { directSession, novaSession, novaReply, type NovaMessage } from '../services/novaVoice.js';
import { runTool } from '../services/tools.js';
import { contactCard, deleteContact, importContacts, listContacts, saveContact, searchContacts } from '../services/contacts.js';
import { learnFromConversation, ownerKnowledge, saveConversation } from '../services/memory.js';

type Guard = (req: FastifyRequest, reply: FastifyReply) => Promise<unknown>;

/** Sessioni vocali aperte: condivise tra le istanze del server, scadono dopo 15 minuti senza battito. */
const VOICE_TTL = 15 * 60000;
type VoiceSession = { userId: number; lastBeat: number; mode?: string };

export async function billVoice(db: DB, sessionId: string, userId: number, now = Date.now(), usage?: RealtimeUsage) {
  const v = await kvGet<VoiceSession>(db, `voice:${sessionId}`);
  if (!v || v.userId !== userId) return null;
  const seconds = Math.min(90, Math.max(0, (now - v.lastBeat) / 1000));
  await kvSet(db, `voice:${sessionId}`, { ...v, lastBeat: now }, VOICE_TTL);
  return consumeMinutes(db, userId, seconds, 'voce', usage);
}

/** Token riportati dal browser tra due battiti (solo per misurare il costo, i minuti si contano sul server). */
const tokens = z.number().int().min(0).max(5_000_000).default(0);
const usageSchema = z
  .object({
    text_in: tokens,
    text_cached: tokens,
    audio_in: tokens,
    audio_cached: tokens,
    text_out: tokens,
    audio_out: tokens,
    live_seconds: z.number().min(0).max(600).default(0),
    backend_in: tokens,
    backend_cached: tokens,
    backend_out: tokens,
  })
  .optional();

/** Errori OpenAI per cui la sessione GPT-Live non è disponibile (modello non abilitato, parametri): si passa a GPT Realtime. */
const liveUnavailable = (e: unknown) => e instanceof OpenAI.APIError && [400, 403, 404, 422].includes(e.status ?? 0);

export const userRoutes =
  (db: DB, auth: { requireUser: Guard }): FastifyPluginAsync =>
  async (app) => {
    app.addHook('preHandler', auth.requireUser);
    const uid = (req: FastifyRequest) => req.user!.id;

    app.get('/me', async (req) => {
      const s = await getPublicSettings(db, uid(req));
      const [subscription, pricing] = await Promise.all([getSubscription(db, uid(req)), getPricing(db)]);
      return { user: req.user, subscription, lowMinutes: pricing.lowMinutes, profile: s.profile, engineMode: s.engine.mode };
    });

    // ---- Pagina Servizio ----
    app.get('/service', async (req) => {
      const [sub, pricing, plans, transactions] = await Promise.all([
        getSubscription(db, uid(req)),
        getPricing(db),
        find(db, 'plans', { where: { active: 1 }, order: [['price_cents', 'asc']] }),
        find(db, 'transactions', { where: { user_id: uid(req) }, order: [['id', 'desc']], limit: 50 }),
      ]);
      return {
        subscription: sub,
        plan: sub.plan_id ? ((await db.get('plans', sub.plan_id)) ?? null) : null,
        plans,
        packs: PACKS,
        topup: { saleCentsPerMinute: await salePriceFor(db, uid(req), pricing), minTopupCents: pricing.minTopupCents, lowMinutes: pricing.lowMinutes },
        transactions,
        demoPayments: config.demoPayments,
      };
    });

    app.post('/service/checkout', async (req, reply) => {
      const body = z
        .object({ type: z.enum(['plan', 'pack', 'topup']), id: z.string().default(''), amountCents: z.number().int().max(100000).optional() })
        .parse(req.body);
      let item: { name: string; price_cents: number } | undefined;
      let price = 0;
      if (body.type === 'topup') {
        const pricing = await getPricing(db);
        price = await salePriceFor(db, uid(req), pricing);
        const amount = body.amountCents ?? 0;
        if (amount < pricing.minTopupCents) return reply.code(400).send({ error: `Ricarica minima ${(pricing.minTopupCents / 100).toFixed(2).replace('.', ',')} €` });
        item = { name: `Ricarica ${minutesFor(amount, price)} minuti`, price_cents: amount };
      } else if (body.type === 'plan') item = (await find<Plan>(db, 'plans', { where: { id: body.id, active: 1 } }))[0] as Plan | undefined;
      else item = PACKS.find((p) => p.id === body.id);
      if (!item) return reply.code(404).send({ error: 'Prodotto non trovato' });
      if (config.demoPayments) {
        const ref = `demo_${randomUUID()}`;
        if (body.type === 'plan') await activatePlan(db, uid(req), body.id, ref);
        else if (body.type === 'topup') await applyTopup(db, uid(req), item.price_cents, price, ref);
        else await applyPack(db, uid(req), body.id, ref);
        return { ok: true, demo: true };
      }
      if (!config.stripeKey) return reply.code(503).send({ error: 'Pagamenti non configurati' });
      const stripe = new Stripe(config.stripeKey);
      const session = await stripe.checkout.sessions.create({
        mode: 'payment',
        customer_email: req.user!.email,
        line_items: [{ quantity: 1, price_data: { currency: 'eur', unit_amount: item.price_cents, product_data: { name: `David — ${item.name}` } } }],
        success_url: `${config.publicUrl}/servizio?pagamento=ok`,
        cancel_url: `${config.publicUrl}/servizio?pagamento=annullato`,
        metadata: { userId: String(uid(req)), type: body.type, id: body.id, ...(body.type === 'topup' ? { saleCentsPerMinute: String(price) } : {}) },
      });
      return { url: session.url };
    });

    app.post('/service/auto-renew', async (req) => {
      const { enabled } = z.object({ enabled: z.boolean() }).parse(req.body);
      await getSubscription(db, uid(req));
      await db.update('subscriptions', uid(req), { auto_renew: enabled ? 1 : 0 });
      return getSubscription(db, uid(req));
    });

    // ---- Impostazioni ----
    app.get('/settings', async (req) => getPublicSettings(db, uid(req)));
    app.put('/settings', async (req) => {
      const patch = (req.body ?? {}) as { integrations?: Record<string, unknown> };
      // Campi gestiti solo dal server o dall'admin (chiave OpenAI assegnata, collegamento Google, ultime sincronizzazioni)
      for (const k of ['adminOpenaiKey', 'googleEmail', 'googleRefreshToken', 'googleLastSync', 'mailLastSync', 'driveEmail', 'driveRefreshToken', 'driveFolderId', 'driveLastBackup']) delete patch.integrations?.[k];
      const saved = await saveSettings(db, uid(req), patch);
      const phone = saved.integrations.sipNumber || saved.integrations.twilioFromNumber;
      if (phone) await db.update('users', uid(req), { phone_number: phone });
      return saved;
    });

    // ---- Verifica collegamenti (semaforo in Impostazioni) ----
    app.get('/integrations/status', async (req) => {
      const s = await getSettings(db, uid(req));
      return { mail: mailerConfigured(s), whatsapp: whatsappConfigured(s), openai: Boolean(openaiKeyFor(s)), email: req.user!.email, phone: s.profile.ownerPhone };
    });
    app.post('/integrations/test', { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (req, reply) => {
      const { target, to } = z.object({ target: z.enum(['mail', 'whatsapp', 'openai']), to: z.string().trim().max(200).optional() }).parse(req.body);
      const s = await getSettings(db, uid(req));
      const text = `Prova di ${s.profile.assistantName}: se leggi questo messaggio, il collegamento funziona.`;
      try {
        if (target === 'mail') {
          const dest = to || req.user!.email;
          await sendMail(s, dest, `Prova email da ${s.profile.assistantName}`, text);
          return { ok: true, detail: `Email di prova inviata a ${dest}` };
        }
        if (target === 'whatsapp') {
          const dest = to || s.profile.ownerPhone;
          if (!dest) return reply.code(400).send({ error: 'Scrivi il numero a cui mandare la prova (o il tuo cellulare nel profilo).' });
          await sendWhatsapp(s, dest, text);
          return { ok: true, detail: `WhatsApp di prova inviato a ${dest}` };
        }
        await openaiFor(s).models.retrieve(config.realtimeModel);
        return { ok: true, detail: `Chiave OpenAI valida, modello ${config.realtimeModel} disponibile` };
      } catch (e) {
        return reply.code(400).send({ error: (e as Error).message });
      }
    });

    // ---- Agenda, messaggi, compiti ----
    app.get('/appointments', async (req) => {
      const q = req.query as { from?: string; to?: string };
      const from = q.from ? new Date(q.from) : new Date(Date.now() - 86400000);
      const to = q.to ? new Date(q.to) : new Date(Date.now() + 30 * 86400000);
      return listAppointments(db, uid(req), from, to);
    });
    app.post('/appointments', async (req, reply) => {
      try {
        const r = await createAppointment(db, uid(req), { ...(req.body as any), source: 'manuale' });
        if (!r.ok) return reply.code(409).send(r);
        await afterChange(db, uid(req), r.appointment.id);
        return r.appointment;
      } catch (e) {
        return reply.code(400).send({ error: (e as Error).message });
      }
    });
    app.patch('/appointments/:id', async (req, reply) => {
      try {
        const r = await updateAppointment(db, uid(req), Number((req.params as { id: string }).id), req.body as any);
        if (!r.ok) return reply.code(409).send(r);
        await afterChange(db, uid(req), r.appointment.id);
        return r.appointment;
      } catch (e) {
        return reply.code(400).send({ error: (e as Error).message });
      }
    });
    app.delete('/appointments/:id', async (req) => {
      const { googleEventId, ...r } = await cancelAppointment(db, uid(req), Number((req.params as { id: string }).id));
      if (r.ok) await afterDelete(db, uid(req), googleEventId);
      return r;
    });

    // ---- Rubrica clienti ----
    const field = (max: number) => z.string().max(max).nullish();
    const contactBody = z.object({ name: field(200), phone: field(40), email: field(200), company: field(200), preferences: field(4000), notes: field(4000) });
    const contactId = (req: FastifyRequest) => Number((req.params as { id: string }).id);
    app.get('/contacts', async (req) => {
      const q = String((req.query as { q?: string }).q ?? '').trim();
      return q ? searchContacts(db, uid(req), q) : listContacts(db, uid(req));
    });
    app.get('/contacts/:id', async (req, reply) => (await contactCard(db, uid(req), contactId(req))) ?? reply.code(404).send({ error: 'Contatto non trovato' }));
    const saveCard = async (req: FastifyRequest, reply: FastifyReply, id?: number) => {
      try {
        const r = await saveContact(db, uid(req), contactBody.parse(req.body), { mode: 'manual', source: 'manuale', id });
        if (r) return r.contact;
        return id ? reply.code(404).send({ error: 'Contatto non trovato' }) : reply.code(400).send({ error: 'Inserisci almeno nome, telefono o email' });
      } catch (e) {
        if (e instanceof z.ZodError) throw e;
        return reply.code(400).send({ error: (e as Error).message });
      }
    };
    app.post('/contacts', async (req, reply) => saveCard(req, reply));
    app.patch('/contacts/:id', async (req, reply) => saveCard(req, reply, contactId(req)));
    app.delete('/contacts/:id', async (req) => deleteContact(db, uid(req), contactId(req)));
    app.post('/contacts/import', { bodyLimit: 5 * 1024 * 1024 }, async (req) => {
      const { contacts } = z.object({ contacts: z.array(contactBody).max(5000) }).parse(req.body);
      return importContacts(db, uid(req), contacts);
    });

    // ---- Google Calendar ----
    app.get('/google/status', async (req) => {
      const i = (await getSettings(db, uid(req))).integrations;
      return { available: googleAvailable(), connected: Boolean(i.googleRefreshToken), email: i.googleEmail, lastSync: i.googleLastSync };
    });
    app.post('/google/connect', async (req, reply) => {
      if (!googleAvailable()) return reply.code(400).send({ error: 'Google Calendar non è ancora attivo sulla piattaforma: l’amministratore deve impostare GOOGLE_CLIENT_ID e GOOGLE_CLIENT_SECRET.' });
      return { url: await authUrl(uid(req)) };
    });
    app.post('/google/sync', async (req, reply) => {
      try {
        return await syncCalendar(db, uid(req));
      } catch (e) {
        return reply.code(400).send({ error: (e as Error).message });
      }
    });
    app.delete('/google', async (req) => {
      await disconnectGoogle(db, uid(req));
      return { ok: true };
    });

    // ---- Google Drive (backup dei dati personali) ----
    const driveError = (reply: FastifyReply, e: unknown) => reply.code(400).send({ error: (e as Error).message });
    app.get('/drive/status', async (req) => {
      const s = await getSettings(db, uid(req));
      const i = s.integrations;
      return { available: googleAvailable(), connected: Boolean(i.driveRefreshToken), email: i.driveEmail, lastBackup: i.driveLastBackup, auto: s.automations.driveAutoBackup };
    });
    app.post('/drive/connect', async (req, reply) => {
      if (!googleAvailable()) return reply.code(400).send({ error: 'Google Drive non è ancora attivo sulla piattaforma: l’amministratore deve impostare GOOGLE_CLIENT_ID e GOOGLE_CLIENT_SECRET.' });
      return { url: await authUrl(uid(req), 'drive') };
    });
    app.get('/drive/backups', async (req, reply) => listBackups(db, uid(req)).catch((e) => driveError(reply, e)));
    app.post('/drive/backup', async (req, reply) => backupNow(db, uid(req)).catch((e) => driveError(reply, e)));
    app.post('/drive/restore', async (req, reply) => {
      const { fileId } = z.object({ fileId: z.string().min(1) }).parse(req.body);
      return restoreBackup(db, uid(req), fileId).catch((e) => driveError(reply, e));
    });
    app.delete('/drive', async (req) => {
      await disconnectDrive(db, uid(req));
      return { ok: true };
    });

    // ---- Posta (IMAP + SMTP) ----
    app.get('/mail', async (req) => {
      const q = req.query as { folder?: Folder; q?: string };
      const s = await getSettings(db, uid(req));
      const folder: Folder = q.folder === 'sent' ? 'sent' : 'inbox';
      return { configured: Boolean(imapConfig(s)), lastSync: s.integrations.mailLastSync, emails: await listEmails(db, uid(req), folder, q.q ?? '') };
    });
    app.get('/mail/:id', async (req, reply) => {
      const e = await getEmail(db, uid(req), Number((req.params as { id: string }).id));
      if (!e) return reply.code(404).send({ error: 'Email non trovata' });
      void markSeen(db, uid(req), e).catch(() => undefined);
      return { ...e, seen: 1, attachments: e.attachments ? JSON.parse(e.attachments) : [] };
    });
    app.post('/mail/sync', async (req, reply) => {
      try {
        return await syncMailbox(db, uid(req));
      } catch (e) {
        return reply.code(400).send({ error: `Sincronizzazione non riuscita: ${(e as Error).message}` });
      }
    });
    app.post('/mail/send', async (req, reply) => {
      const b = z.object({ to: z.string().min(3), cc: z.string().optional(), subject: z.string(), body: z.string().min(1), replyTo: z.number().optional() }).safeParse(req.body);
      if (!b.success) return reply.code(400).send({ error: 'Destinatario e testo sono obbligatori' });
      try {
        return await sendAndStore(db, uid(req), b.data);
      } catch (e) {
        return reply.code(400).send({ error: (e as Error).message });
      }
    });

    // ---- WhatsApp ----
    app.get('/whatsapp/chats', async (req) => ({ configured: whatsappConfigured(await getSettings(db, uid(req))), chats: await listChats(db, uid(req)) }));
    app.get('/whatsapp/chats/:phone', async (req) => chatMessages(db, uid(req), (req.params as { phone: string }).phone));
    app.post('/whatsapp/chats/:phone', async (req, reply) => {
      const text = String((req.body as { text?: string })?.text ?? '').trim();
      if (!text) return reply.code(400).send({ error: 'Messaggio vuoto' });
      try {
        await sendChatMessage(db, uid(req), await getSettings(db, uid(req)), (req.params as { phone: string }).phone, text);
        return { ok: true };
      } catch (e) {
        return reply.code(400).send({ error: (e as Error).message });
      }
    });

    const latest = (t: 'messages' | 'calls' | 'tasks' | 'memories', req: FastifyRequest, limit?: number) =>
      find(db, t, { where: { user_id: uid(req) }, order: [['id', 'desc']], limit });
    app.get('/messages', async (req) => latest('messages', req, 100));
    app.get('/calls', async (req) => latest('calls', req, 50));
    app.get('/tasks', async (req) => latest('tasks', req, 50));
    app.get('/memories', async (req) => latest('memories', req));
    app.delete('/memories', async (req) => {
      await db.removeWhere('memories', { user_id: uid(req) });
      return { ok: true };
    });
    app.delete('/memories/:id', async (req) => {
      const id = Number((req.params as { id: string }).id);
      const m = await db.get('memories', id);
      if (m?.user_id === uid(req)) await db.remove('memories', id);
      return { ok: true };
    });
    /** Fine conversazione personale: Sofia impara preferenze e abitudini in background. */
    app.post('/learn', async (req) => {
      const { transcript } = z.object({ transcript: z.string().max(50000) }).parse(req.body);
      const userId = uid(req);
      await saveConversation(db, userId, transcript);
      void learnFromConversation(db, userId, transcript).catch((e) => req.log.warn({ err: e }, 'apprendimento non riuscito'));
      return { ok: true };
    });

    // ---- Voce in tempo reale: GPT-Live (o GPT Realtime) via WebRTC ----
    const realtimeSession = (s: Awaited<ReturnType<typeof getSettings>>, knowledge: string) => ({
      type: 'realtime' as const,
      model: config.realtimeModel,
      instructions: buildInstructions('web', s, knowledge),
      audio: { input: realtimeAudioInput(s, 'web'), output: { voice: voiceFor(s) as any } },
      tools: toolsFor('web', s) as any,
    });

    const openVoice = async (userId: number, mode?: string) => {
      const sessionId = randomUUID();
      await kvSet(db, `voice:${sessionId}`, { userId, lastBeat: Date.now(), mode }, VOICE_TTL);
      return { sessionId, minutesLeft: (await getSubscription(db, userId)).minutes_left };
    };

    /** Il browser manda la sua offerta WebRTC; il server apre la sessione con la chiave del cliente e restituisce la risposta SDP. */
    app.post('/live/session', async (req, reply) => {
      const { sdp, firstText } = z.object({ sdp: z.string().min(10).max(200_000), firstText: z.string().max(2000).optional() }).parse(req.body);
      if (!(await canUseVoice(db, uid(req)))) return reply.code(402).send({ error: 'Minuti esauriti: rinnova o ricarica dalla Pagina Servizio.' });
      const s = await getSettings(db, uid(req));
      const client = openaiFor(s);
      const knowledge = await ownerKnowledge(db, uid(req));
      const opening = firstText?.trim()
        ? `Il titolare ti ha appena chiamata per nome e ha detto: «${firstText.trim()}». Rispondi subito a questo.`
        : 'Il titolare ti ha appena chiamata per nome: salutalo con calore in una frase breve e chiedi cosa gli serve.';
      if (config.voiceMode === 'direct') {
        const res = await client.realtime.calls.create({ sdp, session: directSession(s, knowledge) as any });
        return { api: 'realtime', model: config.realtimeModel, sdp: await res.text(), ...(await openVoice(uid(req))) };
      }
      if (config.voiceMode === 'nova') {
        const res = await client.realtime.calls.create({ sdp, session: novaSession(s) as any });
        return { api: 'nova', model: config.novaRealtimeModel, sdp: await res.text(), ...(await openVoice(uid(req), 'nova')) };
      }
      if (config.liveModel) {
        try {
          const live = await client.live.create({
            session: {
              model: config.liveModel,
              instructions: buildLiveInstructions(s, knowledge),
              input: [{ role: 'developer', content: [{ type: 'input_text', text: opening }] }],
              audio: { output: { voice: voiceFor(s) as any } },
              safety_identifier: `david-${uid(req)}`,
              delegation: {
                type: 'responses',
                responses: {
                  model: config.liveBackendModel,
                  instructions: buildInstructions('web', s, knowledge),
                  tools: liveToolsFor(s) as any,
                  tool_choice: 'auto',
                  parallel_tool_calls: true,
                  reasoning: { effort: 'low' },
                },
              },
            },
            transport: { type: 'webrtc', sdp },
          });
          return { api: 'live', model: config.liveModel, sdp: live.transport.sdp, ...(await openVoice(uid(req))) };
        } catch (e) {
          if (!liveUnavailable(e)) throw e;
          req.log.warn({ status: (e as InstanceType<typeof OpenAI.APIError>).status, message: (e as Error).message }, 'GPT-Live non disponibile, uso GPT Realtime');
        }
      }
      const res = await client.realtime.calls.create({ sdp, session: realtimeSession(s, knowledge) as any });
      return { api: 'realtime', model: config.realtimeModel, sdp: await res.text(), ...(await openVoice(uid(req))) };
    });

    /** Vecchie app: client secret GPT Realtime, il browser si collega da solo. */
    app.post('/realtime/session', async (req, reply) => {
      if (!(await canUseVoice(db, uid(req)))) return reply.code(402).send({ error: 'Minuti esauriti: rinnova o ricarica dalla Pagina Servizio.' });
      const s = await getSettings(db, uid(req));
      const client = openaiFor(s);
      const secret = await client.realtime.clientSecrets.create({
        expires_after: { anchor: 'created_at', seconds: 600 },
        session: realtimeSession(s, await ownerKnowledge(db, uid(req))),
      });
      return { clientSecret: secret.value, model: config.realtimeModel, ...(await openVoice(uid(req))) };
    });

    app.post('/nova/delegate', { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (req, reply) => {
      const { sessionId, turnId, message } = z.object({ sessionId: z.string().uuid(), turnId: z.string().uuid(), message: z.string().trim().min(1).max(2000) }).parse(req.body);
      const userId = uid(req);
      const session = await kvGet<VoiceSession & { mode?: string }>(db, `voice:${sessionId}`);
      if (!session || session.userId !== userId || session.mode !== 'nova') return reply.code(403).send({ error: 'Sessione NOVA non valida' });
      if (!(await canUseVoice(db, userId))) return reply.code(402).send({ error: 'Minuti esauriti' });
      if (!(await db.claim(`nova-turn:${sessionId}:${turnId}`, VOICE_TTL))) return reply.code(409).send({ error: 'Turno già elaborato o in corso: controlla il risultato prima di ripetere.' });
      const key = `nova-history:${sessionId}`;
      const history = (await kvGet<NovaMessage[]>(db, key)) ?? [];
      const result = await novaReply(db, userId, history, message, await ownerKnowledge(db, userId));
      await kvSet(db, key, [...history, { role: 'user', content: message }, { role: 'assistant', content: result.text }].slice(-24), VOICE_TTL);
      return result;
    });

    app.post('/realtime/heartbeat', async (req) => {
      const { sessionId, end, usage } = z.object({ sessionId: z.string(), end: z.boolean().optional(), usage: usageSchema }).parse(req.body);
      const sub = await billVoice(db, sessionId, uid(req), Date.now(), usage);
      if (end) {
        const v = await kvGet<VoiceSession>(db, `voice:${sessionId}`);
        if (v?.userId === uid(req)) { await kvDelete(db, `voice:${sessionId}`); await kvDelete(db, `nova-history:${sessionId}`); }
      }
      const minutesLeft = sub?.minutes_left ?? (await getSubscription(db, uid(req))).minutes_left;
      return { minutesLeft, lowMinutes: (await getPricing(db)).lowMinutes, stop: minutesLeft <= 0 };
    });

    app.post('/tools/call', async (req) => {
      const { name, args } = z.object({ name: z.string(), args: z.record(z.string(), z.any()).default({}) }).parse(req.body);
      if (name === 'ask_luna') {
        const r = await novaReply(db, uid(req), [], String(args.request ?? '').slice(0, 2000), await ownerKnowledge(db, uid(req)));
        return { output: { answer: r.text }, usage: r.usage, panels: r.panels, device: r.device };
      }
      return { output: await runTool(db, uid(req), name, args, 'web') };
    });
  };
