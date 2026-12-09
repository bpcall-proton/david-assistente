import { rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

process.env.NODE_ENV = 'test';
process.env.VOICE_MODE = 'legacy';
process.env.APP_SECRET = 'test-secret';
process.env.ADMIN_EMAIL = 'admin@test.it';
process.env.ADMIN_PASSWORD = 'admin-password ';
process.env.DEMO_PAYMENTS = 'true';
process.env.GOOGLE_CLIENT_ID = 'gid';
process.env.GOOGLE_CLIENT_SECRET = 'gsecret';
if (process.env.FIRESTORE_EMULATOR_HOST || process.env.TEST_FIRESTORE) process.env.FIRESTORE_PREFIX ||= `test_${Date.now()}_`;

const { renameToSofia } = await import('../src/db.js');
const { withDefaults, find, initStore } = await import('../src/store/index.js');
const { sqliteStore } = await import('../src/store/sqlite.js');
const { buildApp } = await import('../src/buildApp.js');
const { activatePlan, applyPack, applyTopup, consumeMinutes, consumeCredits, getSubscription, savePricing, setUserPrice, usageFromResponse, usageCostCents, userEconomics, warnLowBalance, DEFAULT_PRICING } =
  await import('../src/services/billing.js');
const { saveSettings, getSettings, getPublicSettings, MASK } = await import('../src/services/settings.js');
const { freeSlots, createAppointment, zonedToUtc, checkAvailability, knownCallerNote } = await import('../src/services/agenda.js');
const { toolsFor, buildInstructions, buildLiveInstructions, liveToolsFor, realtimeAudioInput } = await import('../src/services/assistant.js');
const { sipNumber } = await import('../src/services/phone.js');
const { openaiKeyFor } = await import('../src/services/openai.js');
const { isDuplicate, parseLearned, addMemory, ownerKnowledge } = await import('../src/services/memory.js');

type Store = Awaited<ReturnType<typeof import('../src/store/index.js').createStore>>;
type GoogleToken = { uid: string; email?: string; email_verified?: boolean; name?: string; admin?: boolean };

/** Con FIRESTORE_EMULATOR_HOST (emulatore) o TEST_FIRESTORE=1 (progetto vero) i test girano su Firestore, altrimenti su SQLite. */
const onFirestore = Boolean(process.env.FIRESTORE_EMULATOR_HOST || process.env.TEST_FIRESTORE);
const tmpDb = path.join(os.tmpdir(), `david-test-${process.pid}-${Date.now()}.db`);
async function openStore(): Promise<Store> {
  if (onFirestore) return (await import('../src/store/firestore.js')).firestoreStore();
  return sqliteStore(tmpDb);
}
const db: Store = await openStore();
const sqlite = (db as { sqlite?: import('better-sqlite3').Database }).sqlite;
const newUser = (email: string) => db.insert('users', withDefaults('users', { email, name: email.split('@')[0], password_hash: 'x' }));
const googleTokens: Record<string, GoogleToken> = {};
const verifyIdToken = async (t: string) => {
  if (!googleTokens[t]) throw new Error('token non valido');
  return googleTokens[t];
};
let app: Awaited<ReturnType<typeof buildApp>>;

async function login(email: string, password: string) {
  const r = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password } });
  return r.json().token as string;
}

beforeAll(async () => {
  await initStore(db);
  app = await buildApp(db, { verifyIdToken });
});

afterAll(async () => {
  await app?.close();
  await db.close?.();
  if (!onFirestore) for (const f of [tmpDb, `${tmpDb}-wal`, `${tmpDb}-shm`]) rmSync(f, { force: true });
});

describe('voce GPT-Live', () => {
  afterEach(() => vi.unstubAllGlobals());

  async function voiceUser(email: string) {
    const reg = await app.inject({ method: 'POST', url: '/api/auth/register', payload: { email, name: 'Voce', password: 'password123' } });
    const token = reg.json().token as string;
    const me = (await app.inject({ url: '/api/me', headers: { authorization: `Bearer ${token}` } })).json();
    await applyTopup(db, me.user.id, 500, 10, `cs_${email}`);
    await saveSettings(db, me.user.id, { integrations: { openaiApiKey: 'sk-test-voce-0000000000000000000000' } });
    return { authorization: `Bearer ${token}` };
  }

  it('apre GPT-Live 1.1 con Luna e gli strumenti, scambiando l’offerta WebRTC', async () => {
    const h = await voiceUser('live@test.it');
    const calls: Array<{ url: string; body: any }> = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      calls.push({ url: String(url), body: JSON.parse(String(init.body)) });
      return new Response(JSON.stringify({ session: { id: 'live_1' }, transport: { type: 'webrtc', sdp: 'v=0 answer' } }), {
        status: 201,
        headers: { 'content-type': 'application/json' },
      });
    });
    const r = await app.inject({ method: 'POST', url: '/api/live/session', headers: h, payload: { sdp: 'v=0 offer sdp', firstText: 'che tempo fa a Roma?' } });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ api: 'live', model: 'gpt-live-1.1', sdp: 'v=0 answer' });
    expect(calls[0].url).toContain('/v1/live/sessions');
    const { session, transport } = calls[0].body;
    expect(transport).toEqual({ type: 'webrtc', sdp: 'v=0 offer sdp' });
    expect(session.model).toBe('gpt-live-1.1');
    expect(session.delegation.responses.model).toBe('gpt-6-luna');
    expect(session.delegation.responses.tools.map((t: any) => t.name)).toContain('create_appointment');
    expect(session.instructions).toContain('Interruption policy');
    expect(session.instructions).toContain('sottofondo');
    expect(session.input[0].content[0].text).toContain('Roma');
  });

  it('se GPT-Live non è abilitata usa GPT Realtime con meno sensibilità ai rumori', async () => {
    const h = await voiceUser('riserva@test.it');
    const urls: string[] = [];
    let realtimeBody = '';
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      if (!String(url).startsWith('https://')) return new Response('');
      urls.push(String(url));
      if (String(url).includes('/live/')) return new Response(JSON.stringify({ error: { message: 'model not found' } }), { status: 404, headers: { 'content-type': 'application/json' } });
      realtimeBody = await new Response(init.body as BodyInit).text();
      return new Response('v=0 realtime answer', { status: 201, headers: { 'content-type': 'application/sdp' } });
    });
    const r = await app.inject({ method: 'POST', url: '/api/live/session', headers: h, payload: { sdp: 'v=0 offer sdp' } });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ api: 'realtime', sdp: 'v=0 realtime answer' });
    expect(urls[1]).toContain('/v1/realtime/calls');
    expect(realtimeBody).toContain('semantic_vad');
    expect(realtimeBody).toContain('"eagerness":"low"');
    expect(realtimeBody).toContain('far_field');
    expect(realtimeBody).toContain('gpt-realtime-2.1');
    expect(realtimeBody).toContain('gpt-4o-mini-transcribe');
  });

  it('NOVA disattiva le risposte automatiche e conserva il modello di NOVA 5.4', async () => {
    const { novaSession } = await import('../src/services/novaVoice.js');
    const s = await getSettings(db, await newUser('nova-prompt@a.it'));
    const session = novaSession(s);
    expect(session.model).toBe('gpt-realtime-2.1');
    expect(session.audio.output.voice).toBe('marin');
    expect(session.audio.input.transcription.model).toBe('gpt-4o-mini-transcribe');
    expect(session.audio.input.turn_detection).toMatchObject({ type: 'server_vad', silence_duration_ms: 850, create_response: false, interrupt_response: false });
    expect(session.audio.input.transcription).not.toHaveProperty('language');
    expect(session.tool_choice).toBe('none');
  });

  it('prenotazione con promemoria WhatsApp: conferma subito sul canale scelto e semaforo collegamenti', async () => {
    const h = await voiceUser('promemoria@test.it');
    const me = (await app.inject({ url: '/api/me', headers: h })).json();
    await saveSettings(db, me.user.id, { integrations: { whatsappPhoneNumberId: '123', whatsappToken: 'tok' } });
    const sent: any[] = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      if (String(url).includes('graph.facebook.com')) sent.push(JSON.parse(String(init.body)));
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    });
    const starts = new Date(Date.now() + 3 * 86400000).toISOString();
    const r = await app.inject({ method: 'POST', url: '/api/tools/call', headers: h, payload: { name: 'create_appointment', args: { title: 'Tavolo per 4', starts_at: starts, contact_name: 'Anna', contact_phone: '+39 333 1234567', reminder_channel: 'whatsapp' } } });
    expect(r.json().output).toMatchObject({ ok: true, conferma: { inviata: true, canale: 'whatsapp' } });
    expect(sent[0]).toMatchObject({ to: '393331234567' });
    expect(sent[0].text.body).toContain('confermiamo');

    const st = (await app.inject({ url: '/api/integrations/status', headers: h })).json();
    expect(st).toMatchObject({ whatsapp: true, openai: true });
    const t = await app.inject({ method: 'POST', url: '/api/integrations/test', headers: h, payload: { target: 'whatsapp', to: '+393339999999' } });
    expect(t.json()).toMatchObject({ ok: true });
    expect(sent[1]).toMatchObject({ to: '393339999999' });
    const noPhone = await app.inject({ method: 'POST', url: '/api/integrations/test', headers: h, payload: { target: 'whatsapp' } });
    expect(noPhone.statusCode).toBe(400);
  });

  it('voce diretta: gpt-realtime-2.1 risponde da sola, con gli strumenti e ask_luna', async () => {
    const { config } = await import('../src/config.js');
    const h = await voiceUser('diretta@test.it');
    let body = '';
    const urls: string[] = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      if (!String(url).startsWith('https://')) return new Response('');
      urls.push(String(url));
      if (String(url).includes('/realtime/calls')) {
        body = await new Response(init.body as BodyInit).text();
        return new Response('v=0 diretta', { status: 201, headers: { 'content-type': 'application/sdp' } });
      }
      const usage = { prompt_tokens: 100, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 40 } };
      return new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'Fatto, ho organizzato tutto.' } }], usage }), { status: 200, headers: { 'content-type': 'application/json' } });
    });
    config.voiceMode = 'direct';
    try {
      const r = await app.inject({ method: 'POST', url: '/api/live/session', headers: h, payload: { sdp: 'v=0 offer sdp' } });
      expect(r.json()).toMatchObject({ api: 'realtime', model: 'gpt-realtime-2.1', sdp: 'v=0 diretta' });
      expect(urls).toHaveLength(1);
      for (const t of ['server_vad', '"silence_duration_ms":500', '"create_response":true', 'ask_luna', 'end_conversation', 'mia figlia', 'mattina o sera', 'giovedì 9 dicembre alle 21', 'create_appointment', 'gpt-4o-mini-transcribe'])
        expect(body).toContain(t);
      const luna = await app.inject({ method: 'POST', url: '/api/tools/call', headers: h, payload: { name: 'ask_luna', args: { request: 'organizza la settimana' } } });
      expect(luna.json()).toMatchObject({ output: { answer: 'Fatto, ho organizzato tutto.' }, usage: { backend_in: 60, backend_cached: 40, backend_out: 20 } });
    } finally {
      config.voiceMode = 'legacy';
    }
  });

  it('istruzioni e strumenti di Sofia per GPT-Live', async () => {
    const s = await getSettings(db, await newUser('prompt@a.it'));
    expect(buildLiveInstructions(s)).toContain('scherzosa');
    expect(liveToolsFor(s).every((t: any) => t.strict === false)).toBe(true);
    expect(realtimeAudioInput(s, 'telefono').noise_reduction.type).toBe('near_field');
  });
});

describe('fatturazione', () => {
  it('costo reale dai token GPT Realtime e margine sul prezzo al minuto', async () => {
    const usage = usageFromResponse({
      input_token_details: { text_tokens: 1000, audio_tokens: 2000, cached_tokens_details: { text_tokens: 400, audio_tokens: 500 } },
      output_token_details: { text_tokens: 100, audio_tokens: 1000 },
    });
    expect(usage).toMatchObject({ text_in: 600, text_cached: 400, audio_in: 1500, audio_cached: 500, text_out: 100, audio_out: 1000, live_seconds: 0 });
    const u = await newUser('token@a.it');
    await applyTopup(db, u, 1000, 10, 'cs_tok');
    await consumeMinutes(db, u, 60, 'voce', usage);
    await consumeMinutes(db, u, 60, 'voce');
    const e = await userEconomics(db, u);
    expect(e.measured_minutes).toBe(1);
    expect(e.measured_cost_cents).toBeCloseTo(usageCostCents(usage), 6);
    expect(e.provider_cost_cents).toBeCloseTo(usageCostCents(usage) + DEFAULT_PRICING.providerCentsPerMinute, 6);
    expect(e.revenue_cents).toBe(1000);
  });

  it('costo GPT-Live: durata della sessione più i token di Luna', () => {
    const cents = usageCostCents({ live_seconds: 60, backend_in: 1_000_000, backend_cached: 0, backend_out: 0 });
    // 0,05 $ al minuto + 0,10 $ per milione di token in ingresso, al cambio 0,86
    expect(cents).toBeCloseTo((0.05 + 0.1) * 100 * 0.86, 6);
  });

  it('avvisa una volta quando i minuti scendono sotto la soglia e quando finiscono', async () => {
    const u = await newUser('soglia@a.it');
    const p = { ...DEFAULT_PRICING, lowMinutes: 10 };
    expect(await warnLowBalance(db, u, 20, 15, p)).toBeNull();
    expect(await warnLowBalance(db, u, 12, 9, p)).toBe('low');
    expect(await warnLowBalance(db, u, 12, 9, p)).toBeNull();
    expect(await warnLowBalance(db, u, 8, 7, p)).toBeNull();
    expect(await warnLowBalance(db, u, 3, 0, p)).toBe('empty');
  });

  it('porta al listino nuovo i piani non modificati, lascia quelli cambiati dall’admin', async () => {
    await db.update('plans', 'start', { minutes: 60, description: 'Assistente personale, 60 minuti voce/telefono' });
    await db.update('plans', 'business', { minutes: 999 });
    await db.update('plans', 'pro', { minutes: 300, ai_credits: 4000, description: 'Segretaria telefonica + WhatsApp, 300 minuti' });
    await initStore(db);
    expect(await db.get('plans', 'start')).toMatchObject({ minutes: 150, description: 'Assistente personale, 150 minuti voce/telefono' });
    expect((await db.get('plans', 'business'))!.minutes).toBe(999);
    expect((await db.get('plans', 'pro'))!.minutes).toBe(300);
    await db.update('plans', 'business', { minutes: 1300 });
    await db.update('plans', 'pro', { minutes: 450, ai_credits: 3000, description: 'Segretaria telefonica + WhatsApp, 450 minuti' });
  });

  it('attiva un piano una sola volta per lo stesso pagamento e scala i minuti', async () => {
    const u = await newUser('a@a.it');
    expect(await activatePlan(db, u, 'pro', 'cs_1')).toBe(true);
    expect(await activatePlan(db, u, 'pro', 'cs_1')).toBe(false);
    expect((await getSubscription(db, u)).minutes_left).toBe(450);
    // 20 € a 0,10 €/min = 200 minuti, una sola volta per lo stesso pagamento
    expect(await applyTopup(db, u, 2000, 10, 'cs_2')).toBe(true);
    expect(await applyTopup(db, u, 2000, 10, 'cs_2')).toBe(false);
    expect((await getSubscription(db, u)).minutes_left).toBe(650);
    // 90 secondi = 1,5 minuti: 650 - 1,5 = 648,5
    expect((await consumeMinutes(db, u, 90, 'telefono')).minutes_left).toBe(648.5);
    await applyPack(db, u, 'ai1000', 'cs_3');
    expect(await consumeCredits(db, u, 10, 'test')).toBe(true);
    expect((await getSubscription(db, u)).credits_left).toBe(3990);
    expect(await consumeCredits(db, u, 999999, 'troppo')).toBe(false);
    expect(await find(db, 'transactions', { where: { user_id: u, external_id: 'cs_1' } })).toHaveLength(1);
  });
});

describe('impostazioni', () => {
  it('cifra i segreti, li maschera in lettura e non li sovrascrive con la maschera', async () => {
    const u = await newUser('b@b.it');
    await saveSettings(db, u, { integrations: { smtpPass: 'segreto' }, engine: { mode: 'pro' } });
    const raw = ((await db.get('settings', u)) as { data: string }).data;
    expect(raw).not.toContain('segreto');
    expect((await getPublicSettings(db, u)).integrations.smtpPass).toBe(MASK);
    await saveSettings(db, u, { integrations: { smtpPass: MASK } });
    expect((await getSettings(db, u)).integrations.smtpPass).toBe('segreto');
    expect((await getSettings(db, u)).engine.mode).toBe('pro');
  });

  it('il compito delegato esiste solo in Modalità Pro', async () => {
    const s = await getSettings(db, 1);
    expect(toolsFor('web', s).some((t) => t.name === 'delegate_task')).toBe(false);
    expect(toolsFor('web', { ...s, engine: { ...s.engine, mode: 'pro' } }).some((t) => t.name === 'delegate_task')).toBe(true);
    expect(toolsFor('telefono', s).some((t) => t.name === 'end_call')).toBe(true);
    expect(buildInstructions('telefono', s)).toContain('assistente virtuale');
  });

  it('al telefono saluta secondo l’ora con il nome dell’azienda e segue il ruolo assegnato', async () => {
    const base = await getSettings(db, 1);
    const s = { ...base, profile: { ...base.profile, timezone: 'Europe/Rome', companyName: 'Trattoria Da Mario', role: 'Sei la reception del ristorante: chiedi sempre il numero di persone.' } };
    const morning = buildInstructions('telefono', s, '', new Date('2026-12-09T08:00:00Z'));
    expect(morning).toContain('Buongiorno, sono Sofia di Trattoria Da Mario, di cosa ha bisogno?');
    expect(morning).toContain('buona giornata');
    expect(morning).toContain('chiedi sempre il numero di persone');
    const evening = buildInstructions('telefono', s, '', new Date('2026-12-09T19:00:00Z'));
    expect(evening).toContain('Buonasera, sono Sofia');
    expect(evening).toContain('buona serata');
    expect(buildInstructions('telefono', s, '', new Date('2026-12-09T14:00:00Z'))).toContain('buon pomeriggio');
    expect(buildLiveInstructions(s)).toContain('Trattoria Da Mario');
    const custom = { ...s, profile: { ...s.profile, phoneGreeting: 'Buongiorno, Trattoria Da Mario, sono Sofia.' } };
    expect(buildInstructions('telefono', custom, '', new Date('2026-12-09T19:00:00Z'))).toContain('Buonasera, Trattoria Da Mario, sono Sofia.');
  });
});

describe('agenda', () => {
  it('converte l’ora di Roma in UTC (ora solare e legale)', () => {
    expect(zonedToUtc('2027-01-15', '09:00', 'Europe/Rome').toISOString()).toBe('2027-01-15T08:00:00.000Z');
    expect(zonedToUtc('2027-07-15', '09:00', 'Europe/Rome').toISOString()).toBe('2027-07-15T07:00:00.000Z');
  });

  it('rifiuta appuntamenti sovrapposti e calcola gli orari liberi', async () => {
    const u = await newUser('c@c.it');
    expect((await createAppointment(db, u, { title: 'Rossi', starts_at: '2027-01-15T09:00:00+01:00', duration_minutes: 60 })).ok).toBe(true);
    expect((await createAppointment(db, u, { title: 'Bianchi', starts_at: '2027-01-15T09:30:00+01:00' })).ok).toBe(false);
    const slots = await freeSlots(db, u, '2027-01-15', 30, '09:00', '11:00', 'Europe/Rome', new Date('2027-01-01'));
    // 09:00-11:00 = 4 slot da 30 min, 09:00 e 09:30 occupati → restano 10:00 e 10:30
    expect(slots).toEqual(['2027-01-15T09:00:00.000Z', '2027-01-15T09:30:00.000Z']);
  });
});

describe('telefono', () => {
  it('estrae il numero dagli header SIP', () => {
    expect(sipNumber('<sip:+390212345678@sip.api.openai.com>;tag=abc')).toBe('390212345678');
  });
});

describe('API', () => {
  it('registrazione, pagina servizio, acquisto demo e admin', async () => {
    const reg = await app.inject({ method: 'POST', url: '/api/auth/register', payload: { email: 'cliente@test.it', name: 'Cliente', password: 'password123' } });
    expect(reg.statusCode).toBe(200);
    const token = reg.json().token as string;
    const h = { authorization: `Bearer ${token}` };
    const svc = await app.inject({ url: '/api/service', headers: h });
    expect(svc.json().subscription.status).toBe('trial');
    expect((await app.inject({ method: 'POST', url: '/api/service/checkout', headers: h, payload: { type: 'plan', id: 'start' } })).json().ok).toBe(true);
    expect((await app.inject({ method: 'POST', url: '/api/service/checkout', headers: h, payload: { type: 'topup', amountCents: 100 } })).statusCode).toBe(400);
    const bad = await app.inject({ method: 'POST', url: '/api/auth/register', payload: { email: 'non-una-email', name: 'X', password: 'password-lunga' } });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error).toContain('email');
    // 10 minuti di prova + 150 del piano Start = 160
    expect((await app.inject({ url: '/api/service', headers: h })).json().subscription.minutes_left).toBe(160);
    expect((await app.inject({ url: '/api/admin/stats', headers: h })).statusCode).toBe(403);

    const admin = { authorization: `Bearer ${await login('admin@test.it', 'admin-password')}` };
    const cliente = (await app.inject({ url: '/api/me', headers: h })).json().user.id as number;
    // Prezzo generale 0,08 €/min, per questo cliente 0,05: 10 € = 200 minuti
    const pricing = { providerCentsPerMinute: 5, saleCentsPerMinute: 8, lowMinutes: 10, minTopupCents: 500 };
    expect((await app.inject({ method: 'PUT', url: '/api/admin/pricing', headers: h, payload: pricing })).statusCode).toBe(403);
    expect((await app.inject({ method: 'PUT', url: '/api/admin/pricing', headers: admin, payload: pricing })).json()).toEqual(pricing);
    expect((await app.inject({ url: '/api/service', headers: h })).json().topup.saleCentsPerMinute).toBe(8);
    await app.inject({ method: 'PUT', url: `/api/admin/users/${cliente}/price`, headers: admin, payload: { saleCentsPerMinute: 5 } });
    expect((await app.inject({ method: 'POST', url: '/api/service/checkout', headers: h, payload: { type: 'topup', amountCents: 1000 } })).json().ok).toBe(true);
    expect((await app.inject({ url: '/api/service', headers: h })).json().subscription.minutes_left).toBe(360);
    await app.inject({ method: 'PUT', url: `/api/admin/users/${cliente}/price`, headers: admin, payload: { saleCentsPerMinute: null } });
    expect((await app.inject({ url: `/api/admin/users/${cliente}`, headers: admin })).json().price).toEqual({ own: null, general: 8 });
    await savePricing(db, DEFAULT_PRICING);
    await setUserPrice(db, cliente, null);
    const stats = (await app.inject({ url: '/api/admin/stats', headers: admin })).json();
    expect(stats.revenueMonthCents).toBeGreaterThanOrEqual(1900);
    const users = (await app.inject({ url: '/api/admin/users?q=cliente', headers: admin })).json();
    const id = users[0].id;
    const keyUrl = `/api/admin/users/${id}/openai-key`;
    expect((await app.inject({ method: 'PUT', url: keyUrl, headers: h, payload: { key: 'sk-x' } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'PUT', url: keyUrl, headers: admin, payload: { key: 'sbagliata' } })).statusCode).toBe(400);
    const adminKey = 'sk-proj-admin-assegnata-1234567890abcd';
    expect((await app.inject({ method: 'PUT', url: keyUrl, headers: admin, payload: { key: adminKey } })).json().admin).toBe('sk-…abcd');
    expect((await app.inject({ url: `/api/admin/users/${id}`, headers: admin })).json().openaiKey.admin).toBe('sk-…abcd');
    // il cliente non vede la chiave e non la può cambiare; ha la precedenza sulla sua chiave personale
    await app.inject({ method: 'PUT', url: '/api/settings', headers: h, payload: { integrations: { adminOpenaiKey: 'sk-cliente-che-prova-a-cambiarla-0000', openaiApiKey: 'sk-personale-del-cliente-000000000000' } } });
    const pub = (await app.inject({ url: '/api/settings', headers: h })).json();
    expect(pub.integrations.adminOpenaiKey).toBe(MASK);
    expect(JSON.stringify(pub)).not.toContain(adminKey);
    expect(openaiKeyFor(await getSettings(db, id))).toBe(adminKey);
    await app.inject({ method: 'PUT', url: keyUrl, headers: admin, payload: { key: '' } });
    expect(openaiKeyFor(await getSettings(db, id))).toBe('sk-personale-del-cliente-000000000000');
    expect((await app.inject({ method: 'POST', url: `/api/admin/users/${id}/status`, headers: admin, payload: { status: 'blocked' } })).statusCode).toBe(200);
    expect((await app.inject({ url: '/api/me', headers: h })).statusCode).toBe(403);
    expect((await app.inject({ method: 'DELETE', url: `/api/admin/users/${id}`, headers: admin })).statusCode).toBe(200);
    expect((await app.inject({ url: '/api/me', headers: h })).statusCode).toBe(401);
  });
});

describe('agenda, Google Calendar, WhatsApp e posta', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('crea con ora di fine, rifiuta le sovrapposizioni salvo force', async () => {
    const u = await newUser('cal@a.it');
    const a = await createAppointment(db, u, { title: 'A', starts_at: '2030-01-10T09:00:00Z', ends_at: '2030-01-10T10:30:00Z' });
    expect(a.ok && a.appointment.ends_at).toBe('2030-01-10T10:30:00.000Z');
    expect((await createAppointment(db, u, { title: 'B', starts_at: '2030-01-10T10:00:00Z' })).ok).toBe(false);
    expect((await createAppointment(db, u, { title: 'B', starts_at: '2030-01-10T10:00:00Z', force: true })).ok).toBe(true);
  });

  it('sincronizza in due direzioni con Google Calendar', async () => {
    const { syncCalendar } = await import('../src/services/google.js');
    const u = await newUser('g@a.it');
    await saveSettings(db, u, { integrations: { googleRefreshToken: 'refresh' } });
    const now = new Date('2030-03-01T08:00:00Z');
    await createAppointment(db, u, { title: 'Locale', starts_at: '2030-03-02T09:00:00Z' });
    await db.insert(
      'appointments',
      withDefaults('appointments', { user_id: u, title: 'Vecchio', starts_at: '2030-03-03T09:00:00Z', ends_at: '2030-03-03T10:00:00Z', google_event_id: 'gone' }),
    );
    const calls: Array<{ url: string; method: string }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        calls.push({ url, method: init?.method ?? 'GET' });
        const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200 });
        if (url.includes('oauth2')) return json({ access_token: 'tok' });
        if (init?.method === 'POST') return json({ id: 'new-from-david' });
        return json({
          items: [
            { id: 'ev1', summary: 'Dentista', start: { dateTime: '2030-03-05T14:00:00+01:00' }, end: { dateTime: '2030-03-05T15:00:00+01:00' } },
            { id: 'ev2', summary: 'Ferie', start: { date: '2030-03-10' }, end: { date: '2030-03-11' } },
            { id: 'ev3', status: 'cancelled' },
          ],
        });
      }),
    );
    const r = await syncCalendar(db, u, now);
    expect(r).toMatchObject({ imported: 2, removed: 1, exported: 1 });
    const rows = await find<any>(db, 'appointments', { where: { user_id: u }, order: [['starts_at', 'asc']] });
    expect(rows.map((x) => x.title)).toEqual(['Locale', 'Dentista', 'Ferie']);
    expect(rows[0].google_event_id).toBe('new-from-david');
    expect(rows[1].starts_at).toBe('2030-03-05T13:00:00.000Z');
    expect(rows[2].all_day).toBe(1);
    expect(calls.some((c) => c.method === 'POST' && c.url.includes('/calendars/primary/events'))).toBe(true);
  });

  it('raggruppa le chat WhatsApp per numero e le segna lette', async () => {
    const { listChats, chatMessages } = await import('../src/services/whatsapp.js');
    const u = await newUser('w@a.it');
    const ins = (direction: string, counterpart: string, subject: string | null, body: string, status: string) =>
      db.insert('messages', withDefaults('messages', { user_id: u, channel: 'whatsapp', direction, counterpart, subject, body, status }));
    await ins('in', '393331112222', 'Mario', 'Ciao', 'received');
    await ins('out', '393331112222', null, 'Buongiorno Mario', 'sent');
    await ins('in', '393334445555', null, 'Info?', 'received');
    const chats = await listChats(db, u);
    expect(chats).toHaveLength(2);
    const mario = chats.find((c) => c.phone === '393331112222')!;
    expect(mario).toMatchObject({ name: 'Mario', unread: 1, total: 2, last_body: 'Buongiorno Mario' });
    expect(await chatMessages(db, u, '+39 333 111 2222')).toHaveLength(2);
    expect((await listChats(db, u)).find((c) => c.phone === '393331112222')!.unread).toBe(0);
  });

  it('elenca e cerca la posta sincronizzata', async () => {
    const { listEmails, imapConfig } = await import('../src/services/mailbox.js');
    const u = await newUser('m@a.it');
    const ins = (message_id: string, from_addr: string, subject: string, date: string, snippet: string) =>
      db.insert('emails', withDefaults('emails', { user_id: u, folder: 'inbox', message_id, from_addr, subject, date, snippet }));
    await ins('<1@x>', 'anna@studio.it', 'Preventivo', '2030-01-01T10:00:00Z', 'Allego il preventivo');
    await ins('<2@x>', 'luca@x.it', 'Riunione', '2030-01-02T10:00:00Z', 'Ci vediamo');
    expect((await listEmails(db, u, 'inbox')).map((e) => e.subject)).toEqual(['Riunione', 'Preventivo']);
    expect(await listEmails(db, u, 'inbox', 'anna')).toHaveLength(1);
    await saveSettings(db, u, { integrations: { smtpHost: 'smtp.studio.it', smtpUser: 'me@studio.it', smtpPass: 'pw' } });
    expect(imapConfig(await getSettings(db, u))).toMatchObject({ host: 'imap.studio.it', port: 993, user: 'me@studio.it' });
  });
});

describe('Sofia: nome e memoria', () => {

  // Migrazione dei vecchi database SQLite: su Firestore i dati nascono già con Sofia
  it.skipIf(onFirestore)('chi aveva ancora David passa a Sofia, nome e parola di attivazione', async () => {
    const u = await newUser('sofia@a.it');
    await db.put('settings', u, { user_id: u, data: JSON.stringify({ profile: { assistantName: 'David', wakeWord: 'david' } }) });
    renameToSofia(sqlite!);
    const s = await getSettings(db, u);
    expect(s.profile.assistantName).toBe('Sofia');
    expect(s.profile.wakeWord).toBe('sofia');
    expect(buildInstructions('web', s)).toContain('sei una donna');
    await saveSettings(db, u, { profile: { wakeWord: 'david' } });
    expect((await getSettings(db, u)).profile.wakeWord).toBe('david');
    s.automations.learnHabits = false;
    expect(buildInstructions('web', s)).not.toContain('senza chiederlo');
  });

  it('impara senza duplicati e usa la memoria solo nella conversazione personale', async () => {
    const u = await newUser('mem@a.it');
    const learned = parseLearned(
      '{"memorie":[{"tipo":"preferenza","testo":"Il titolare preferisce gli appuntamenti al mattino"},{"tipo":"sconosciuto","testo":"x"}],"consigli":[{"testo":"Bloccare la pausa pranzo in agenda"}]}',
    );
    expect(learned).toEqual([
      { kind: 'preferenza', content: 'Il titolare preferisce gli appuntamenti al mattino' },
      { kind: 'consiglio', content: 'Bloccare la pausa pranzo in agenda' },
    ]);
    expect(parseLearned('non json')).toEqual([]);
    for (const l of learned) expect(await addMemory(db, u, l.content, l.kind, 'automatica')).toBe(true);
    expect(await addMemory(db, u, 'il titolare preferisce appuntamenti al mattino')).toBe(false);
    expect(isDuplicate('Il figlio si chiama Marco', ['Il titolare preferisce il caffè amaro'])).toBe(false);
    expect(isDuplicate('Il titolare preferisce il caffè amaro con latte di soia la mattina', ['Il titolare preferisce il caffè amaro'])).toBe(false);
    const k = await ownerKnowledge(db, u);
    expect(k).toContain('[preferenza] Il titolare preferisce gli appuntamenti al mattino');
    expect(k).toContain('Bloccare la pausa pranzo');
  });

  it('le correzioni del titolare diventano regole in testa alla memoria', async () => {
    const u = await newUser('regole@a.it');
    expect(parseLearned('{"memorie":[{"tipo":"regola","testo":"Quando il titolare dice alle 9 per una cena intende le 21"}]}')).toEqual([
      { kind: 'regola', content: 'Quando il titolare dice alle 9 per una cena intende le 21' },
    ]);
    await addMemory(db, u, 'Il titolare beve il caffè amaro', 'preferenza');
    await addMemory(db, u, 'Quando il titolare dice alle 9 per una cena intende le 21', 'regola');
    const k = await ownerKnowledge(db, u);
    expect(k.indexOf('alle 9 per una cena')).toBeLessThan(k.indexOf('caffè amaro'));
    expect(k).toContain('hanno la precedenza');
    expect(await addMemory(db, u, 'Il titolare non beve il caffè amaro', 'regola')).toBe(true);
    const k2 = await ownerKnowledge(db, u);
    expect(k2).toContain('non beve il caffè amaro');
    expect(k2).not.toContain('[preferenza] Il titolare beve il caffè amaro');
    expect(await addMemory(db, u, 'Il titolare non beve il caffè amaro', 'regola')).toBe(false);
    const s = await getSettings(db, u);
    expect(buildInstructions('web', s)).toContain('kind "regola"');
    expect(buildLiveInstructions(s)).toContain('check_availability');
  });

  it('verifica davvero la disponibilità e riconosce chi ha già prenotato', async () => {
    const u = await newUser('disponibile@a.it');
    const tz = 'Europe/Rome';
    const day = new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(new Date(Date.now() + 2 * 86400000));
    const ten = zonedToUtc(day, '10:00', tz).toISOString();
    await createAppointment(db, u, { title: 'Visita', starts_at: ten, duration_minutes: 60, contact_name: 'Mario Rossi', contact_phone: '+39 333 111 2233' });
    const busy = await checkAvailability(db, u, zonedToUtc(day, '10:30', tz).toISOString(), 30, '09:00', '19:00', tz);
    expect(busy).toMatchObject({ libero: false, fuori_orario: false, occupato_da: [{ titolo: 'Visita' }] });
    expect(busy.alternative.length).toBeGreaterThan(0);
    const evening = await checkAvailability(db, u, zonedToUtc(day, '21:00', tz).toISOString(), 30, '09:00', '19:00', tz);
    expect(evening).toMatchObject({ libero: true, fuori_orario: true, occupato_da: [] });
    expect(evening.alternative.length).toBeGreaterThan(0);
    expect(await checkAvailability(db, u, zonedToUtc(day, '22:00', tz).toISOString(), 30, null, null, tz)).toMatchObject({ libero: true, fuori_orario: false, alternative: [] });
    const near = await checkAvailability(db, u, zonedToUtc(day, '10:30', tz).toISOString(), 30, null, null, tz);
    expect(near).toMatchObject({ libero: false, fuori_orario: false });
    expect(near.alternative[0].starts_at).toBe(zonedToUtc(day, '08:30', tz).toISOString());
    expect(await knownCallerNote(db, u, '00393331112233', tz)).toContain('Mario Rossi');
    expect(await knownCallerNote(db, u, '3331112233', tz)).toContain('Mario Rossi');
    expect(await knownCallerNote(db, u, '+443331112233', tz)).toBe('');
    expect(await knownCallerNote(db, u, '+39 0 333 111 2233', tz)).toBe('');
    expect(await knownCallerNote(db, u, '+393339998877', tz)).toBe('');
    const s = await getSettings(db, u);
    expect(buildInstructions('telefono', s)).toContain('recapito telefonico per eventuali variazioni');
    expect(buildInstructions('web', s)).toContain('Discoteca');
    expect(buildInstructions('web', s)).toContain('Non ripeterti');
  });
});

describe('backup su Google Drive', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('esporta e ripristina i dati personali senza segreti', async () => {
    const { exportUserData, importUserData } = await import('../src/services/drive.js');
    const u = await newUser('drive1@a.it');
    await saveSettings(db, u, { engine: { customLlmApiKey: 'chiave-segreta' }, profile: { ownerName: 'Michele' } });
    await createAppointment(db, u, { title: 'Commercialista', starts_at: '2031-01-10T09:00:00Z' });
    await addMemory(db, u, 'Preferisce gli appuntamenti al mattino', 'preferenza');
    await getSubscription(db, u);
    const backup = await exportUserData(db, u);
    const text = JSON.stringify(backup);
    expect(text).not.toContain('chiave-segreta');
    expect(text).not.toContain('minutes_left');
    expect(text).not.toContain('password_hash');
    expect(backup.tables.appointments[0]).not.toHaveProperty('user_id');

    await db.removeWhere('appointments', { user_id: u });
    await db.removeWhere('memories', { user_id: u });
    await saveSettings(db, u, { profile: { ownerName: '' } });
    const r = await importUserData(db, u, JSON.parse(JSON.stringify(backup)));
    expect(r).toMatchObject({ appointments: 1, memories: 1 });
    expect((await find(db, 'appointments', { where: { user_id: u } }))[0]).toMatchObject({ title: 'Commercialista', user_id: u });
    expect((await getSettings(db, u)).profile.ownerName).toBe('Michele');
    expect((await getSettings(db, u)).engine.customLlmApiKey).toBe('chiave-segreta');
    await expect(importUserData(db, u, { foo: 1 } as never)).rejects.toThrow();
    expect(await find(db, 'appointments', { where: { user_id: u } })).toHaveLength(1);
  });

  it('carica il backup nella cartella David e tiene solo gli ultimi 14', async () => {
    const { backupNow, KEEP_BACKUPS } = await import('../src/services/drive.js');
    const u = await newUser('drive2@a.it');
    await saveSettings(db, u, { integrations: { driveRefreshToken: 'refresh' } });
    const calls: Array<{ url: string; method: string; body?: string }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        const method = init?.method ?? 'GET';
        calls.push({ url, method, body: typeof init?.body === 'string' ? init.body : undefined });
        const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200 });
        if (url.includes('oauth2')) return json({ access_token: 'tok' });
        if (url.includes('/upload/')) return json({ id: 'b-new', name: 'david-backup.json', createdTime: '2031-01-01T00:00:00Z' });
        if (method === 'POST') return json({ id: 'folder1' });
        if (method === 'DELETE') return new Response(null, { status: 204 });
        return json({ files: Array.from({ length: KEEP_BACKUPS + 2 }, (_, i) => ({ id: `b${i}`, name: `b${i}`, createdTime: '' })) });
      }),
    );
    const f = await backupNow(db, u, new Date('2031-01-01T00:00:00Z'));
    expect(f.id).toBe('b-new');
    const upload = calls.find((c) => c.url.includes('/upload/'))!;
    expect(upload.body).toContain('"parents":["folder1"]');
    expect(calls.filter((c) => c.method === 'DELETE').map((c) => c.url.split('/').pop())).toEqual(['b14', 'b15']);
    expect((await getSettings(db, u)).integrations).toMatchObject({ driveFolderId: 'folder1', driveLastBackup: '2031-01-01T00:00:00.000Z' });
  });
});

describe('accesso con Google (Firebase) e dati persistenti', () => {
  const me = async (token: string) => (await app.inject({ url: '/api/me', headers: { authorization: `Bearer ${token}` } })).json();
  const google = (idToken: string) => app.inject({ method: 'POST', url: '/api/auth/google', payload: { idToken } });

  it('la prima volta crea l’account con la prova, poi riusa sempre lo stesso', async () => {
    googleTokens['tok-nuovo-000000000001'] = { uid: 'g-uid-1', email: 'Nuovo@Gmail.com', email_verified: true, name: 'Nuovo Cliente', admin: true };
    const first = await google('tok-nuovo-000000000001');
    expect(first.statusCode).toBe(200);
    expect(first.json().created).toBe(true);
    const m = await me(first.json().token);
    expect(m.user).toMatchObject({ email: 'nuovo@gmail.com', name: 'Nuovo Cliente', role: 'user' });
    expect(m.subscription).toMatchObject({ status: 'trial', minutes_left: 10, credits_left: 100 });
    const again = await google('tok-nuovo-000000000001');
    expect(again.json().created).toBe(false);
    expect((await me(again.json().token)).user.id).toBe(m.user.id);
    expect(await find(db, 'transactions', { where: { user_id: m.user.id, kind: 'trial' } })).toHaveLength(1);
    const pw = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'nuovo@gmail.com', password: 'qualsiasi' } });
    expect(pw.statusCode).toBe(401);
    expect(pw.json().error).toContain('Google');
  });

  it('collega Google a un account già registrato con la stessa email', async () => {
    const reg = await app.inject({ method: 'POST', url: '/api/auth/register', payload: { email: 'misto@test.it', name: 'Misto', password: 'password123' } });
    const id = (await me(reg.json().token)).user.id;
    googleTokens['tok-misto-000000000002'] = { uid: 'g-uid-2', email: 'misto@test.it', email_verified: true };
    const g = await google('tok-misto-000000000002');
    expect(g.json().created).toBe(false);
    expect((await me(g.json().token)).user.id).toBe(id);
    expect((await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'misto@test.it', password: 'password123' } })).statusCode).toBe(200);
  });

  it('rifiuta token non validi, email non verificate e account bloccati', async () => {
    expect((await google('tok-inesistente-0000000')).statusCode).toBe(401);
    googleTokens['tok-noverify-00000000003'] = { uid: 'g-uid-3', email: 'x@test.it', email_verified: false };
    expect((await google('tok-noverify-00000000003')).statusCode).toBe(401);
    googleTokens['tok-blocked-000000000004'] = { uid: 'g-uid-4', email: 'blocked@test.it', email_verified: true };
    const id = (await me((await google('tok-blocked-000000000004')).json().token)).user.id;
    await db.update('users', id, { status: 'blocked' });
    expect((await google('tok-blocked-000000000004')).statusCode).toBe(403);
  });

  it('legge la configurazione web copiata dalla console Firebase in ogni formato', async () => {
    const { config } = await import('../src/config.js');
    const { webConfig } = await import('../src/services/firebase.js');
    const before = config.firebase.webConfig;
    const want = { apiKey: 'AIza-test', authDomain: 'p.firebaseapp.com', projectId: 'p', appId: '1:2:web:3' };
    for (const raw of [
      JSON.stringify(want),
      'const firebaseConfig = {\n  apiKey: "AIza-test",\n  authDomain: "p.firebaseapp.com",\n  projectId: "p",\n  appId: "1:2:web:3",\n};',
      'apiKey: "AIza-test", authDomain: "p.firebaseapp.com", projectId: "p", appId: "1:2:web:3"',
    ]) {
      config.firebase.webConfig = raw;
      expect(webConfig()).toEqual(want);
    }
    config.firebase.webConfig = 'non valida';
    expect(webConfig()).toBeNull();
    config.firebase.webConfig = before;
  });

  it('la configurazione pubblica non espone chiavi del server', async () => {
    const r = await app.inject({ url: '/api/auth/config' });
    expect(r.statusCode).toBe(200);
    expect(JSON.stringify(r.json())).not.toContain('private_key');
  });

  it('gli account restano dopo il riavvio del server', async () => {
    await app.inject({ method: 'POST', url: '/api/auth/register', payload: { email: 'resta@test.it', name: 'Resta', password: 'password123' } });
    const db2 = await openStore();
    await initStore(db2);
    const app2 = await buildApp(db2, { verifyIdToken });
    const r = await app2.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'resta@test.it', password: 'password123' } });
    expect(r.statusCode).toBe(200);
    const admins = await find(db2, 'users', { where: { email: 'admin@test.it' } });
    expect(admins).toHaveLength(1);
    await app2.close();
    if (!onFirestore) await db2.close?.();
  });
});

describe('rubrica clienti', () => {
  it('salva i clienti da prenotazioni e chiamate, li riconosce e importa la rubrica senza doppioni', async () => {
    const { searchContacts, contactCard, saveContact } = await import('../src/services/contacts.js');
    const { runTool } = await import('../src/services/tools.js');
    const { listChats } = await import('../src/services/whatsapp.js');
    const u = await newUser('rubrica@a.it');
    const tz = 'Europe/Rome';
    await createAppointment(db, u, { title: 'Cena', starts_at: '2031-02-10T19:00:00Z', contact_name: 'Giulia Bianchi', contact_phone: '+39 347 555 1234', contact_email: 'Giulia@Example.it' });
    const [giulia] = await searchContacts(db, u, 'giulia');
    expect(giulia).toMatchObject({ name: 'Giulia Bianchi', phone: '393475551234', email: 'giulia@example.it', source: 'agenda' });

    expect(await runTool(db, u, 'save_contact', { phone: '+39 333 000 0000', preferences: 'Tavolo all’aperto', notes: 'x' }, 'telefono', '00393475551234')).toMatchObject({ ok: true });
    expect(await runTool(db, u, 'save_contact', { preferences: 'Tavolo all’aperto' }, 'telefono', '393475551234')).toMatchObject({ ok: true });
    expect(await runTool(db, u, 'save_contact', { name: 'Mario' }, 'whatsapp')).toHaveProperty('error');
    const note = await knownCallerNote(db, u, '3475551234', tz);
    expect(note).toContain('Giulia Bianchi');
    expect(note).toContain('Preferenze: Tavolo all’aperto.');
    expect(note).not.toContain('Note del titolare');
    expect((await searchContacts(db, u, '333 000'))).toHaveLength(0);

    await saveContact(db, u, { phone: '+39 320 111 2222' }, { mode: 'auto', source: 'telefono', touch: true });
    expect(await knownCallerNote(db, u, '3201112222', tz)).toBe('');

    const res = await app.inject({ method: 'POST', url: '/api/auth/register', payload: { name: 'R', email: 'rubrica-api@a.it', password: 'password123' } });
    const auth = { authorization: `Bearer ${res.json().token}` };
    const imp = await app.inject({
      method: 'POST',
      url: '/api/contacts/import',
      headers: auth,
      payload: { contacts: [{ name: 'Luca Verdi', phone: '0039 345 999 8877' }, { name: 'Luca V.', phone: '+393459998877', email: 'luca@x.it' }, { name: '', phone: '3331' }] },
    });
    expect(imp.json()).toEqual({ created: 1, updated: 1, skipped: 1 });
    const list = (await app.inject({ url: '/api/contacts?q=luca', headers: auth })).json();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ name: 'Luca Verdi', email: 'luca@x.it' });
    expect((await app.inject({ method: 'PATCH', url: `/api/contacts/${list[0].id}`, headers: auth, payload: { email: 'non-valida' } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'PATCH', url: `/api/contacts/${list[0].id}`, headers: auth, payload: { notes: 'Cliente storico', company: '' } })).json()).toMatchObject({ notes: 'Cliente storico', company: null });
    expect((await app.inject({ method: 'POST', url: '/api/contacts', headers: auth, payload: { notes: 'solo note' } })).statusCode).toBe(400);
    expect((await app.inject({ url: `/api/contacts/${giulia.id}`, headers: auth })).statusCode).toBe(404);

    expect(await runTool(db, u, 'find_contact', { query: 'bianchi' }, 'web')).toMatchObject({ contatti: [{ name: 'Giulia Bianchi', phone: '+393475551234', email: 'giulia@example.it' }] });
    const card = await contactCard(db, u, giulia.id);
    expect(card?.appointments.map((a) => a.title)).toEqual(['Cena']);
    await db.insert('messages', withDefaults('messages', { user_id: u, channel: 'whatsapp', direction: 'in', counterpart: '393475551234', subject: 'Giuly', body: 'Ciao', status: 'received' }));
    expect((await listChats(db, u))[0].name).toBe('Giulia Bianchi');
    expect((await contactCard(db, u, giulia.id))?.messages).toHaveLength(1);
    const s = await getSettings(db, u);
    expect(toolsFor('telefono', s).map((t) => t.name)).toContain('save_contact');
    expect(toolsFor('telefono', s).map((t) => t.name)).not.toContain('find_contact');
    expect(buildInstructions('web', s)).toContain('find_contact');
  });
});

describe('conversazioni precedenti', () => {
  it('ricorda la bozza preparata nella conversazione prima e la passa alla successiva', async () => {
    const { saveConversation, ownerKnowledge } = await import('../src/services/memory.js');
    const u = await newUser('bozze@a.it');
    await saveConversation(db, u, 'Titolare: prepara un WhatsApp per Marco: «Ci vediamo domani alle 10»\nSofia: Ecco la bozza: «Ci vediamo domani alle 10». La invio?\nTitolare: aspetta');
    for (let i = 0; i < 6; i++) await saveConversation(db, u, `Titolare: ${'chiacchiera '.repeat(300)}${i}`);
    const k = await ownerKnowledge(db, u);
    expect(k).toContain('Ultime conversazioni');
    expect(k).toContain('chiacchiera 5');
    expect(k.length).toBeLessThan(15000);
    const v = await newUser('bozze2@a.it');
    await saveConversation(db, v, 'Titolare: prepara la mail per Anna con il preventivo');
    expect(await ownerKnowledge(db, v)).toContain('mail per Anna');
    expect(await ownerKnowledge(db, v)).not.toContain('Marco');
  });
});

describe('rubrica', () => {
  it('riconosce lo stesso numero con prefisso internazionale e senza lo 0 nazionale', async () => {
    const { samePhone } = await import('../src/services/contacts.js');
    expect(samePhone('+39 333 1234567', '3331234567')).toBe(true);
    expect(samePhone('+39 06 1234567', '06 1234567')).toBe(true);
    expect(samePhone('+44 7700 900123', '07700 900123')).toBe(true);
    expect(samePhone('+39 333 1234567', '3331234568')).toBe(false);
    expect(samePhone('06 12345678', '3612345678')).toBe(false);
    expect(samePhone('06 12345678', '+39 612345678')).toBe(false);
  });
});
