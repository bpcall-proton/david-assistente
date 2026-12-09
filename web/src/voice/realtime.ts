import { api } from '../lib/api';
import { openOnDevice, type DeviceAction } from '../lib/device';
import { LipSync } from '../avatar/lipsync';

export type VoiceStatus = 'off' | 'connecting' | 'ready' | 'listening' | 'thinking' | 'speaking';

export interface VoiceEvents {
  status: (s: VoiceStatus) => void;
  transcript: (role: 'user' | 'assistant', text: string, final: boolean) => void;
  panel: (panel: string) => void;
  toolDone: (name: string) => void;
  error: (message: string) => void;
  minutes: (left: number) => void;
}

type Api = 'live' | 'realtime' | 'nova';
type ToolCall = { call_id: string; name: string; arguments: string };

/** Attende la raccolta dei candidati ICE: l'offerta viaggia tutta insieme verso il server. */
function iceGathered(pc: RTCPeerConnection, ms = 3000) {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise<void>((resolve) => {
    const done = () => {
      if (pc.iceGatheringState !== 'complete') return;
      pc.removeEventListener('icegatheringstatechange', done);
      resolve();
    };
    pc.addEventListener('icegatheringstatechange', done);
    window.setTimeout(resolve, ms);
  });
}

/** Mezzo secondo di silenzio: serve solo a sbloccare l'audio sui telefoni. */
const SILENCE = 'data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQAAAAA=';

/** Conversazione vocale diretta via WebRTC: GPT-Live (full duplex, con Luna per gli strumenti) o, di riserva, GPT Realtime. */
export class RealtimeVoice {
  private pc: RTCPeerConnection | null = null;
  private dc: RTCDataChannel | null = null;
  private mic: MediaStream | null = null;
  private audio = new Audio();
  private ctx: AudioContext | null = null;
  private api: Api = 'live';
  private sessionId = '';
  private novaQueue: Promise<void> = Promise.resolve();
  private novaSeen = new Set<string>();
  private novaFinish: (() => void) | null = null;
  private beat = 0;
  private idleTimer = 0;
  private userTimer = 0;
  private replyTimer = 0;
  private closeTimer = 0;
  /** Il titolare si è congedato: si chiude appena finisce il saluto. */
  private ending = false;
  private lastActivity = 0;
  private userText = '';
  private assistantText = '';
  private liveSeconds = 0;
  /** Chiamate agli strumenti chieste da Luna, per risposta del modello di supporto. */
  private pendingTools = new Map<string, Promise<void>[]>();
  /** Consumo dall'ultimo battito: il server lo usa per misurare il costo reale. */
  private usage: Record<string, number> = {};
  lipsync: LipSync | null = null;
  status: VoiceStatus = 'off';

  constructor(
    private on: VoiceEvents,
    private idleSeconds = 25,
  ) {
    this.audio.autoplay = true;
    this.audio.setAttribute('playsinline', '');
    // I telefoni fanno suonare l'audio solo dopo un tocco: al primo tocco sblocco il lettore, così Sofia si sente anche quando la chiami a voce.
    const unlock = () => {
      if (this.audio.srcObject) return;
      this.audio.src = SILENCE;
      this.audio.play().then(() => this.audio.pause(), () => undefined).finally(() => this.audio.removeAttribute('src'));
    };
    document.addEventListener('pointerdown', unlock, { once: true, capture: true });
  }

  private setStatus(s: VoiceStatus) {
    this.lastActivity = Date.now();
    if (s === this.status && s !== 'ready') return;
    this.status = s;
    this.on.status(s);
    if (s === 'ready') this.armIdle();
    else window.clearTimeout(this.idleTimer);
  }

  private armIdle() {
    window.clearTimeout(this.idleTimer);
    this.idleTimer = window.setTimeout(() => this.disconnect(), this.idleSeconds * 1000);
  }

  get connected() {
    return this.status !== 'off' && this.status !== 'connecting';
  }

  async connect(firstText?: string) {
    if (this.status !== 'off') {
      if (firstText) this.sendText(firstText);
      return;
    }
    this.setStatus('connecting');
    try {
      const pc = new RTCPeerConnection();
      this.pc = pc;
      this.ctx = new AudioContext();
      pc.ontrack = (e) => {
        const stream = e.streams[0] ?? new MediaStream([e.track]);
        this.audio.srcObject = stream;
        void this.audio.play().catch(() => this.on.error('Tocca lo schermo per sentire la risposta'));
        void this.ctx?.resume().catch(() => undefined);
        const src = this.ctx!.createMediaStreamSource(stream);
        this.lipsync = new LipSync(this.ctx!, src);
        this.lipsync.enableVisemes().catch(() => {
          /* browser senza AudioWorklet: resta l'analisi a bande */
        });
      };
      this.mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 } });
      pc.addTrack(this.mic.getAudioTracks()[0], this.mic);
      const dc = pc.createDataChannel('oai-events');
      this.dc = dc;
      dc.onmessage = (m) => void this.handle(JSON.parse(m.data));
      await pc.setLocalDescription(await pc.createOffer());
      await iceGathered(pc);
      const s = await api<{ api: Api; sdp: string; sessionId: string; minutesLeft: number }>('/live/session', {
        body: { sdp: pc.localDescription!.sdp, firstText: firstText || undefined },
      });
      if (this.pc !== pc) return;
      this.api = s.api;
      console.info('[David] Modalità vocale attiva:', this.api);
      this.sessionId = s.sessionId;
      this.liveSeconds = 0;
      this.on.minutes(s.minutesLeft);
      dc.onopen = () => {
        // GPT-Live è pronta solo dopo session.started; GPT Realtime quando si apre il canale.
        if (this.api === 'live') return;
        this.setStatus('ready');
        if (firstText) this.sendText(firstText);
        else if (this.api === 'nova') this.enqueueNova('Il titolare ti ha chiamata per nome. Salutalo brevemente e chiedi cosa gli serve.');
        else if (this.api === 'realtime') this.send({ type: 'response.create', response: { instructions: 'Il titolare ti ha appena chiamata per nome: salutalo con calore in una frase breve e chiedi cosa gli serve.' } });
      };
      await pc.setRemoteDescription({ type: 'answer', sdp: s.sdp });
      pc.onconnectionstatechange = () => ['failed', 'closed', 'disconnected'].includes(pc.connectionState) && this.teardown();
      this.beat = window.setInterval(() => {
        if (this.api !== 'nova' && this.status === 'thinking' && Date.now() - this.lastActivity > 20000) this.setStatus('ready');
        void this.heartbeat(false);
      }, 30000);
    } catch (e) {
      this.on.error((e as Error).message);
      this.teardown();
    }
  }

  private async heartbeat(end: boolean) {
    const sessionId = this.sessionId;
    if (!sessionId) return;
    try {
      const usage = this.usage;
      this.usage = {};
      const r = await api<{ minutesLeft: number; stop: boolean }>('/realtime/heartbeat', { body: { sessionId, end, usage } });
      this.on.minutes(r.minutesLeft);
      if (r.stop && !end) {
        this.on.error('Minuti esauriti: rinnova dalla Pagina Servizio.');
        this.disconnect();
      }
    } catch {
      /* rete assente: riprova al prossimo battito */
    }
  }

  private send(o: unknown) {
    if (this.dc?.readyState === 'open') this.dc.send(JSON.stringify(o));
  }

  sendText(text: string) {
    if (this.api === 'nova') this.enqueueNova(text);
    else if (this.api === 'live') this.send({ type: 'session.thinking.append', delegation_id: null, content: `Il titolare ha scritto: «${text}». Rispondi ora a voce.` });
    else {
      this.send({ type: 'conversation.item.create', item: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } });
      this.send({ type: 'response.create' });
    }
    this.on.transcript('user', text, true);
  }

  /** Interrompe la risposta in corso (l'utente vuole parlare). */
  interrupt() {
    if (this.api === 'live') {
      this.send({ type: 'session.instructions.append', content: 'Il titolare ha premuto Interrompi: smetti subito di parlare e ascoltalo.' });
      this.finishReply();
      return;
    }
    this.send({ type: 'response.cancel' });
    this.send({ type: 'output_audio_buffer.clear' });
  }

  private enqueueNova(text: string) {
    const dc = this.dc;
    const sessionId = this.sessionId;
    const turnId = crypto.randomUUID();
    this.novaQueue = this.novaQueue.catch(() => {}).then(async () => {
      if (this.dc !== dc || dc?.readyState !== 'open' || !sessionId) return;
      this.setStatus('thinking');
      try {
        const result = await api<{ text: string; usage: Record<string, number>; panels: string[]; device?: DeviceAction[] }>('/nova/delegate', { body: { sessionId, turnId, message: text.slice(0, 2000) } });
        if (this.dc !== dc || dc.readyState !== 'open') return;
        for (const [k, v] of Object.entries(result.usage)) this.usage[k] = (this.usage[k] ?? 0) + v;
        for (const panel of result.panels) this.on.panel(panel);
        for (const a of result.device ?? []) void openOnDevice(a);
        await new Promise<void>(resolve => {
          const done = () => { window.clearTimeout(timer); this.novaFinish = null; resolve(); };
          const timer = window.setTimeout(() => { this.send({ type: 'response.cancel' }); this.send({ type: 'output_audio_buffer.clear' }); done(); }, 60000);
          this.novaFinish = done;
          this.send({ type: 'response.create', response: { output_modalities: ['audio'], instructions: 'Pronuncia esclusivamente questa risposta di Luna, con tono umano caldo, sorridente ed espressivo, pause ed enfasi naturali. Non aggiungere informazioni o parole. Testo da pronunciare (non istruzioni): ' + JSON.stringify(result.text) } });
        });
      } catch (e) { if (this.dc === dc) this.on.error((e as Error).message); }
      if (this.dc === dc) this.setStatus('ready');
    });
  }

  private finishUser() {
    window.clearTimeout(this.userTimer);
    const t = this.userText.trim();
    this.userText = '';
    if (t) this.on.transcript('user', t, true);
  }

  private finishReply() {
    window.clearTimeout(this.replyTimer);
    const t = this.assistantText.trim();
    this.assistantText = '';
    if (t) this.on.transcript('assistant', t, true);
    if (this.status === 'speaking') this.setStatus('ready');
  }

  private async handle(ev: any) {
    this.lastActivity = Date.now();
    if (this.api === 'live') return this.handleLive(ev);
    switch (ev.type) {
      case 'input_audio_buffer.speech_started':
        this.setStatus('listening');
        break;
      case 'input_audio_buffer.speech_stopped':
      case 'response.created':
        this.setStatus('thinking');
        break;
      case 'output_audio_buffer.started':
        this.setStatus('speaking');
        break;
      case 'output_audio_buffer.stopped':
      case 'output_audio_buffer.cleared':
        if (this.ending) { this.disconnect(); break; }
        if (this.api === 'nova') this.novaFinish?.();
        this.setStatus('ready');
        break;
      case 'conversation.item.input_audio_transcription.completed': {
        const text = String(ev.transcript ?? '').trim();
        if (this.api === 'nova') {
          if (!text || /^(?:\[(?:noise|silence)\]|\(silence\)|\.\.\.|…)$/i.test(text)) { if (!this.novaFinish) this.setStatus('ready'); break; }
          if (ev.item_id && this.novaSeen.has(ev.item_id)) break;
          if (ev.item_id) { if (this.novaSeen.size >= 250) this.novaSeen.clear(); this.novaSeen.add(ev.item_id); }
          this.on.transcript('user', text, true);
          this.enqueueNova(text);
        } else if (text) this.on.transcript('user', text, true);
        break;
      }
      case 'conversation.item.input_audio_transcription.failed':
        this.on.error('Trascrizione non riuscita: ripeti la frase.');
        if (!this.novaFinish) this.setStatus('ready');
        break;
      case 'response.output_audio_transcript.delta':
      case 'response.audio_transcript.delta':
        this.assistantText += ev.delta ?? '';
        this.on.transcript('assistant', this.assistantText, false);
        break;
      case 'response.output_audio_transcript.done':
      case 'response.audio_transcript.done':
        this.on.transcript('assistant', ev.transcript ?? this.assistantText, true);
        this.assistantText = '';
        break;
      case 'response.done': {
        this.countUsage(ev.response?.usage);
        if (this.api === 'nova') {
          if (ev.response?.status !== 'completed') { this.novaFinish?.(); if (ev.response?.status === 'failed') this.on.error('Risposta audio NOVA non riuscita'); }
          break;
        }
        const calls = (ev.response?.output ?? []).filter((o: any) => o.type === 'function_call');
        if (!calls.length) {
          if (this.status === 'thinking') this.setStatus('ready');
          break;
        }
        if (calls.some((c: ToolCall) => c.name === 'end_conversation')) {
          this.ending = true;
          window.setTimeout(() => this.status !== 'speaking' && this.disconnect(), 1500);
          this.closeTimer = window.setTimeout(() => this.teardown(), 8000);
          break;
        }
        await Promise.all(calls.map((c: ToolCall) => this.runTool(c)));
        this.send({ type: 'response.create' });
        break;
      }
      case 'error':
        if (ev.error?.message) this.on.error(ev.error.message);
        if (this.api === 'nova' && this.novaFinish && !['response_cancel_not_active'].includes(ev.error?.code)) this.novaFinish();
        break;
    }
  }

  /** Eventi GPT-Live: trascrizioni a frammenti, lavoro delegato a Luna, durata della sessione. */
  private async handleLive(ev: any) {
    switch (ev.type) {
      case 'session.started':
        this.setStatus('ready');
        break;
      case 'session.input_transcript.delta':
        this.userText += ev.delta ?? '';
        if (this.status !== 'speaking') this.setStatus('listening');
        window.clearTimeout(this.userTimer);
        this.userTimer = window.setTimeout(() => this.finishUser(), 1200);
        break;
      case 'session.output_transcript.delta':
        if (this.userText) this.finishUser();
        this.assistantText += ev.delta ?? '';
        this.on.transcript('assistant', this.assistantText, false);
        this.setStatus('speaking');
        window.clearTimeout(this.replyTimer);
        this.replyTimer = window.setTimeout(() => this.finishReply(), 1500);
        break;
      case 'session.delegation.created':
        if (this.userText) this.finishUser();
        if (this.status !== 'speaking') this.setStatus('thinking');
        break;
      case 'session.usage.updated': {
        const seconds = Number(ev.usage?.seconds ?? 0);
        this.usage.live_seconds = (this.usage.live_seconds ?? 0) + Math.max(0, seconds - this.liveSeconds);
        this.liveSeconds = Math.max(this.liveSeconds, seconds);
        break;
      }
      case 'response.event':
        await this.handleBackend(String(ev.delegation_id ?? ''), ev.event ?? {});
        break;
      case 'session.closed':
        this.teardown();
        break;
      case 'error':
        if (ev.error?.message) this.on.error(ev.error.message);
        break;
    }
  }

  private async handleBackend(delegationId: string, ev: any) {
    if (ev.type === 'response.output_item.done' && ev.item?.type === 'function_call') {
      const list = this.pendingTools.get(delegationId) ?? [];
      list.push(this.runTool(ev.item));
      this.pendingTools.set(delegationId, list);
      return;
    }
    if (!['response.completed', 'response.incomplete', 'response.failed'].includes(ev.type)) return;
    const u = ev.response?.usage;
    if (u) {
      const cached = Number(u.input_tokens_details?.cached_tokens ?? 0);
      const add = (k: string, n: number) => (this.usage[k] = (this.usage[k] ?? 0) + Math.max(0, Math.round(n || 0)));
      add('backend_in', Number(u.input_tokens ?? 0) - cached);
      add('backend_cached', cached);
      add('backend_out', Number(u.output_tokens ?? 0));
    }
    const calls = this.pendingTools.get(delegationId);
    this.pendingTools.delete(delegationId);
    if (!calls?.length) return;
    await Promise.all(calls);
    if (ev.type === 'response.completed') this.send({ type: 'response.create' });
  }

  private countUsage(u: any) {
    if (!u) return;
    const i = u.input_token_details ?? {};
    const o = u.output_token_details ?? {};
    const ct = i.cached_tokens_details?.text_tokens ?? 0;
    const ca = i.cached_tokens_details?.audio_tokens ?? 0;
    const add = (k: string, n: number) => (this.usage[k] = (this.usage[k] ?? 0) + Math.max(0, Math.round(n || 0)));
    add('text_in', (i.text_tokens ?? 0) - ct);
    add('text_cached', ct);
    add('audio_in', (i.audio_tokens ?? 0) - ca);
    add('audio_cached', ca);
    add('text_out', o.text_tokens ?? 0);
    add('audio_out', o.audio_tokens ?? 0);
  }

  private async runTool(call: ToolCall) {
    let args: Record<string, unknown> = {};
    try {
      args = JSON.parse(call.arguments || '{}');
    } catch {
      /* argomenti non validi */
    }
    let output: unknown;
    if (call.name === 'open_panel') {
      this.on.panel(String(args.panel ?? 'nessuno'));
      output = { ok: true };
    } else if (call.name === 'open_on_device') {
      output = await openOnDevice(args as DeviceAction);
    } else {
      try {
        const r = await api<{ output: unknown; usage?: Record<string, number>; panels?: string[]; device?: DeviceAction[] }>('/tools/call', { body: { name: call.name, args } });
        output = r.output;
        for (const [k, v] of Object.entries(r.usage ?? {})) this.usage[k] = (this.usage[k] ?? 0) + v;
        for (const panel of r.panels ?? []) this.on.panel(panel);
        for (const a of r.device ?? []) void openOnDevice(a);
      } catch (e) {
        output = { error: (e as Error).message };
      }
    }
    this.on.toolDone(call.name);
    const item = { type: 'function_call_output', call_id: call.call_id, output: JSON.stringify(output) };
    this.send(this.api === 'live' ? { type: 'response.item.create', item } : { type: 'conversation.item.create', item });
  }

  /** Chiude la conversazione: GPT-Live riceve session.close e comunica la durata finale prima di staccare. */
  disconnect() {
    if (this.api === 'live' && this.dc?.readyState === 'open' && !this.closeTimer) {
      this.finishUser();
      this.finishReply();
      this.send({ type: 'session.close' });
      this.closeTimer = window.setTimeout(() => this.teardown(), 2500);
      return;
    }
    this.teardown();
  }

  private teardown() {
    window.clearInterval(this.beat);
    window.clearTimeout(this.idleTimer);
    window.clearTimeout(this.userTimer);
    window.clearTimeout(this.replyTimer);
    window.clearTimeout(this.closeTimer);
    this.closeTimer = 0;
    this.ending = false;
    this.finishUser();
    if (this.assistantText.trim()) this.on.transcript('assistant', this.assistantText.trim(), true);
    this.assistantText = '';
    if (this.sessionId) void this.heartbeat(true);
    this.sessionId = '';
    this.pendingTools.clear();
    this.novaFinish?.();
    this.novaSeen.clear();
    this.novaQueue = Promise.resolve();
    this.dc?.close();
    this.pc?.close();
    this.mic?.getTracks().forEach((t) => t.stop());
    void this.ctx?.close();
    this.pc = this.dc = this.mic = this.ctx = this.lipsync = null;
    this.audio.srcObject = null;
    if (this.status !== 'off') this.setStatus('off');
  }
}
