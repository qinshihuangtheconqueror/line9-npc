/**
 * LINE 9 // The Last Dispatch — Live CRT Oscilloscope Companion & Browser Simulator.
 * Strict textContent rendering (no unsafe HTML injection), callId-scoped events, and live WAV SFX playback.
 */

interface ClueItem {
  id: string;
  title: string;
  detail: string;
  discoveredOnLine: number;
}

interface WatchMsg {
  type: string;
  callId?: string;
  [key: string]: any;
}

interface PublicConfig {
  simulatorEnabled?: boolean;
  outboundEnabled?: boolean;
  outboundTokenRequired?: boolean;
  smsEpilogueEnabled?: boolean;
  hotlineNumber?: string;
}

interface GlobalStats {
  totalCalls?: number;
  uniqueCallers?: number;
  endings?: Record<string, number>;
}

const $ = <T extends HTMLElement = HTMLElement>(id: string): T => document.getElementById(id) as T;

const params = new URLSearchParams(location.search);
let simulate = params.get('simulate') !== '0';
let activePairCode = (params.get('code') ?? '').replace(/[^A-Za-z0-9]/g, '').toUpperCase().slice(0, 12);

let ws: WebSocket | null = null;
let reconnectTimer: number | undefined;
let simReady = false;
let callLive = false;
let call: { id: string; startedAt: number; maxCallMs: number } | null = null;
let npcBubble: HTMLElement | null = null;
let sfxAudioEnabled = true;
let outboundEnabled = false;
let outboundTokenRequired = false;
let outboundBusy = false;
let currentPanic = 30;
let currentBattery = 100;
let activeSpeakingPulse = 0;
let interruptTimer: number | undefined;
let sfxIndicatorTimer: number | undefined;

const LINE_LABELS: Record<number, string> = {
  1: 'LINE 1 · MARA VANCE',
  2: 'LINE 2 · 1994 TAPE LOOP',
  4: 'LINE 4 · SECRET ARCHIVE',
};

// ------------------------------------------------------------------------------------------------
// WebSocket connection
// ------------------------------------------------------------------------------------------------

function setConn(state: 'connecting' | 'open' | 'closed', text: string): void {
  const el = $('conn');
  el.dataset.state = state;
  el.querySelector('span')!.textContent = text;
}

function connect(): void {
  window.clearTimeout(reconnectTimer);
  if (ws) {
    const old = ws;
    ws = null;
    old.onclose = null;
    try {
      old.close();
    } catch {
      /* ignore */
    }
  }
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const qs = new URLSearchParams();
  if (activePairCode) qs.set('code', activePairCode);
  else if (simulate) qs.set('simulate', '1');
  const qsText = qs.toString();
  const socket = new WebSocket(`${proto}://${location.host}/ws/watch${qsText ? `?${qsText}` : ''}`);
  ws = socket;
  setConn('connecting', 'CONNECTING…');
  socket.onopen = () => setConn('open', activePairCode ? `PAIR ${activePairCode}` : 'CONNECTED');
  socket.onmessage = (ev) => {
    try {
      handle(JSON.parse(String(ev.data)) as WatchMsg);
    } catch (err) {
      console.error('bad watch frame', err);
    }
  };
  socket.onclose = () => {
    if (ws !== socket) return;
    setConn('closed', 'RECONNECTING…');
    simReady = false;
    if (callLive) {
      callLive = false;
      call = null;
      npcBubble = null;
      $('call-card').dataset.state = 'ended';
      $('live-badge').querySelector('span')!.textContent = 'DISCONNECTED';
    }
    syncControls();
    reconnectTimer = window.setTimeout(connect, 1500);
  };
}

function send(msg: Record<string, unknown>): void {
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
}

// ------------------------------------------------------------------------------------------------
// Event dispatcher (callId-scoped)
// ------------------------------------------------------------------------------------------------

function handle(m: WatchMsg): void {
  if (m.type === 'call_started') {
    onCallStarted(m);
    return;
  }
  if (m.callId && call && m.callId !== call.id) return;
  switch (m.type) {
    case 'sim_ready':
      simReady = true;
      $('mode-pill').hidden = false;
      syncControls();
      break;
    case 'state_updated':
      onStateUpdated(m);
      break;
    case 'transcript':
      onTranscript(m);
      break;
    case 'sfx_played':
      onSfxPlayed(m);
      break;
    case 'dtmf':
      pressKey(String(m.digit ?? ''));
      $('keypad-buffer').textContent = `BUF: ${m.buffer ? String(m.buffer) : '—'}`;
      break;
    case 'interrupted':
      onInterrupted(m);
      break;
    case 'ending_unlocked':
      onEndingUnlocked(m);
      break;
    case 'sms_epilogue':
      onSmsEpilogue(m);
      break;
    case 'latency':
      if (m.turns) $('lat-p50').textContent = `p50: ${m.p50Ms} ms`;
      break;
    case 'call_ended':
      onCallEnded();
      void loadStats();
      break;
  }
}

function resetUi(): void {
  $('transcript').textContent = '';
  npcBubble = null;
  $('ending-banner').hidden = true;
  const sms = $('sms-epilogue-badge');
  sms.hidden = true;
  sms.textContent = '';
  sms.dataset.status = '';
  $('keypad-buffer').textContent = 'BUF: —';
  $('epoch').textContent = '1';
  $('lat-p50').textContent = 'p50: —';
  $('returning-banner').hidden = true;
  renderClues([]);
}

function onCallStarted(m: WatchMsg): void {
  resetUi();
  call = {
    id: String(m.callId ?? ''),
    startedAt: Date.parse(String(m.startedAt ?? '')) || Date.now(),
    maxCallMs: Number(m.maxCallMs) || 300_000,
  };
  callLive = true;
  $('call-card').dataset.state = 'live';
  $('live-badge').querySelector('span')!.textContent = 'LIVE TRUNK';
  $('call-number').textContent = String(m.from ?? 'UNKNOWN');
  $('call-sub').textContent = m.to ? `Patched to ${m.to}` : 'Active Sub-Station 9 session';
  const code = String(m.pairingCode ?? '------').slice(0, 8);
  const pairEl = $('pair-code');
  pairEl.textContent = '';
  for (const ch of code) {
    const b = document.createElement('b');
    b.textContent = ch;
    pairEl.append(b);
  }
  if (m.returningCaller) {
    const prior = Array.isArray(m.priorEndings) ? m.priorEndings.length : 0;
    const rb = $('returning-banner');
    rb.hidden = false;
    rb.textContent = `REDIAL MEMORY ACTIVE · CALL #${Number(m.priorCallCount ?? 1) + 1} · ${prior}/5 ENDINGS SEEN`;
    if (Array.isArray(m.priorEndings)) {
      for (const e of m.priorEndings) markEndingBadge(String(e));
    }
  }
  syncControls();
}

function onStateUpdated(m: WatchMsg): void {
  const s = m.state;
  if (!s) return;
  const lineNum = Number(s.line ?? 1);
  $('line-pill').textContent = LINE_LABELS[lineNum] ?? `LINE ${lineNum}`;
  $('epoch').textContent = String(s.epoch ?? 1);
  const trust = Math.max(0, Math.min(100, Number(s.trust ?? 0)));
  const panic = Math.max(0, Math.min(100, Number(s.panic ?? 0)));
  const battery = Math.max(0, Math.min(100, Number(s.battery ?? 0)));
  currentPanic = panic;
  currentBattery = battery;
  $('val-trust').textContent = `${trust}%`;
  $('bar-trust').style.width = `${trust}%`;
  $('val-panic').textContent = `${panic}%`;
  $('bar-panic').style.width = `${panic}%`;
  $('val-battery').textContent = `${battery}%`;
  $('bar-battery').style.width = `${battery}%`;
  $('val-wrong').textContent = `${Number(s.wrongCodeAttempts ?? 0)}/3`;
  $('val-inj').textContent = String(Number(s.promptInjectionHits ?? 0));
  $('val-ext4').textContent = s.line4Unlocked ? 'UNLOCKED' : 'LOCKED';
  $('keypad-buffer').textContent = `BUF: ${s.keypadBuffer ? String(s.keypadBuffer) : '—'}`;
  const bp = $('breaker-pill');
  bp.textContent = s.breakerLit ? 'BREAKER: LIT' : 'BREAKER: DARK';
  bp.classList.toggle('lit', Boolean(s.breakerLit));
  if (Array.isArray(m.cluesDetailed)) {
    renderClues(m.cluesDetailed as ClueItem[]);
  }
}

function onTranscript(m: WatchMsg): void {
  document.getElementById('transcript-empty')?.remove();
  const role = String(m.role ?? 'system');
  const text = String(m.text ?? '');
  const line = Number(m.line ?? 1);

  if (role === 'npc' && !m.final) {
    activeSpeakingPulse = 1;
    if (!npcBubble) {
      npcBubble = appendTranscriptBubble('npc', String(m.speaker ?? 'MARA'), line, text);
    } else {
      npcBubble.querySelector('.bubble')!.textContent = text;
    }
    scrollTranscript();
    return;
  }

  if (role === 'npc' && m.final) {
    activeSpeakingPulse = 0.6;
    if (npcBubble) {
      npcBubble.querySelector('.bubble')!.textContent = text;
      if (m.interrupted) npcBubble.classList.add('interrupted');
      npcBubble = null;
    } else {
      const node = appendTranscriptBubble('npc', String(m.speaker ?? 'MARA'), line, text);
      if (m.interrupted) node.classList.add('interrupted');
    }
    scrollTranscript();
    return;
  }

  npcBubble = null;
  appendTranscriptBubble(role as 'caller' | 'system', String(m.speaker ?? (role === 'caller' ? 'CALLER' : 'SYSTEM')), line, text);
  scrollTranscript();
}

function appendTranscriptBubble(role: 'caller' | 'npc' | 'system', speaker: string, line: number, text: string): HTMLElement {
  const wrap = document.createElement('div');
  wrap.className = `msg ${role}${role === 'npc' ? ` line${line}` : ''}`;
  if (role !== 'system') {
    const who = document.createElement('div');
    who.className = 'who';
    who.textContent = speaker;
    wrap.append(who);
  }
  const bubble = document.createElement('div');
  bubble.className = 'bubble';
  bubble.textContent = text;
  wrap.append(bubble);
  $('transcript').append(wrap);
  return wrap;
}

function scrollTranscript(): void {
  const t = $('transcript');
  t.scrollTop = t.scrollHeight;
}

function onSfxPlayed(m: WatchMsg): void {
  const name = String(m.sfx ?? '');
  if (!name) return;
  activeSpeakingPulse = 1.25;
  const ind = $('sfx-indicator');
  ind.textContent = `▶ SFX: ${name.toUpperCase()}.WAV`;
  window.clearTimeout(sfxIndicatorTimer);
  sfxIndicatorTimer = window.setTimeout(() => {
    ind.textContent = callLive ? 'CARRIER ACTIVE · 8 kHz PCM' : 'IDLE · 60 Hz HUM';
  }, 2200);
  if (sfxAudioEnabled && /^[a-z0-9-]+$/.test(name)) {
    const audio = new Audio(`/sfx/${name}.wav`);
    audio.volume = 0.55;
    void audio.play().catch(() => {});
  }
}

function onInterrupted(m: WatchMsg): void {
  activeSpeakingPulse = 1.6;
  $('epoch').textContent = String(m.epoch ?? 1);
  $('interrupt-detail').textContent = `· PANIC +${Number(m.panicDelta ?? 8)}% · EPOCH ${m.epoch}`;
  const b = $('interrupt-banner');
  b.classList.add('show');
  window.clearTimeout(interruptTimer);
  interruptTimer = window.setTimeout(() => b.classList.remove('show'), 3200);
}

function markEndingBadge(endingId: string): void {
  const li = document.querySelector<HTMLElement>(`#ending-grid li[data-ending="${CSS.escape(endingId)}"]`);
  if (!li) return;
  li.classList.add('unlocked');
  if (endingId === 'WRONG_VALVE' || endingId === 'LINE_DEAD' || endingId === 'SILENT_DISCONNECT') {
    li.classList.add('bad');
  }
}

function onEndingUnlocked(m: WatchMsg): void {
  const ending = String(m.ending ?? '');
  markEndingBadge(ending);
  const banner = $('ending-banner');
  banner.hidden = false;
  $('ending-title').textContent = `ENDING UNLOCKED · ${String(m.title ?? ending)}`;
  $('ending-summary').textContent = String(m.summary ?? '');
}

function onSmsEpilogue(m: WatchMsg): void {
  const el = $('sms-epilogue-badge');
  const status = String(m.status ?? 'skipped');
  el.hidden = false;
  el.dataset.status = status;
  if (status === 'sent') {
    el.textContent = `✓ SMS EPILOGUE SENT ${m.toMasked ? `TO ${m.toMasked}` : ''}`;
  } else if (status === 'failed') {
    el.textContent = `SMS EPILOGUE FAILED (${String(m.reason ?? 'network')})`;
  } else {
    el.textContent = `SMS EPILOGUE SKIPPED (${String(m.reason ?? 'sim/off')})`;
  }
}

function onCallEnded(): void {
  callLive = false;
  npcBubble = null;
  $('call-card').dataset.state = 'ended';
  $('live-badge').querySelector('span')!.textContent = 'CARRIER LOST';
  syncControls();
}

function renderClues(clues: ClueItem[]): void {
  const list = $('clue-list');
  list.textContent = '';
  $('clue-count').textContent = `${clues.length} discovered`;
  if (!clues.length) {
    const li = document.createElement('li');
    li.className = 'clue-empty';
    li.textContent = 'No clues recovered yet. Ask Mara about the wall, flash breaker *, or patch Line 2.';
    list.append(li);
    return;
  }
  for (const c of clues) {
    const li = document.createElement('li');
    li.className = 'clue-item';
    const b = document.createElement('b');
    b.textContent = `[LINE ${c.discoveredOnLine}] ${c.title}`;
    const s = document.createElement('small');
    s.textContent = c.detail;
    li.append(b, s);
    list.append(li);
  }
}

// ------------------------------------------------------------------------------------------------
// Config, outbound PSTN trigger & stats
// ------------------------------------------------------------------------------------------------

function setOutboundFeedback(kind: 'info' | 'ok' | 'err', text: string): void {
  const el = $('outbound-feedback');
  el.dataset.kind = kind;
  el.textContent = text;
}

function syncOutboundControls(): void {
  const toInput = $<HTMLInputElement>('outbound-to');
  const tokInput = $<HTMLInputElement>('outbound-token');
  const tokWrap = document.getElementById('outbound-token-wrap');
  const btn = $<HTMLButtonElement>('btn-outbound');
  const badge = $('outbound-status');
  tokInput.hidden = !outboundTokenRequired;
  if (tokWrap) tokWrap.hidden = !outboundTokenRequired;
  toInput.disabled = !outboundEnabled || outboundBusy;
  tokInput.disabled = !outboundEnabled || outboundBusy;
  btn.disabled = !outboundEnabled || outboundBusy;
  badge.dataset.ready = outboundEnabled ? '1' : '0';
  badge.textContent = outboundEnabled ? 'PSTN READY' : 'SIM ONLY';
  btn.textContent = outboundBusy ? 'Dialing…' : 'Dial Me';
}

async function loadPublicConfig(): Promise<void> {
  try {
    const res = await fetch('/api/config', { headers: { Accept: 'application/json' } });
    if (!res.ok) return;
    const cfg = (await res.json()) as PublicConfig;
    if (cfg.simulatorEnabled === false) {
      simulate = false;
      syncControls();
    }
    outboundEnabled = Boolean(cfg.outboundEnabled);
    outboundTokenRequired = Boolean(cfg.outboundTokenRequired);
    if (cfg.hotlineNumber) {
      const pill = $('hotline-pill');
      pill.textContent = `☎ ${cfg.hotlineNumber}`;
      pill.hidden = false;
    }
    syncOutboundControls();
    if (!outboundEnabled) {
      setOutboundFeedback('info', 'Set TWILIO_* + ENABLE_OUTBOUND_CALLS=1 to dial real phones.');
    }
  } catch {
    outboundEnabled = false;
    syncOutboundControls();
  }
}

async function loadStats(): Promise<void> {
  try {
    const res = await fetch('/api/stats', { headers: { Accept: 'application/json' } });
    if (!res.ok) return;
    const data = (await res.json()) as GlobalStats;
    $('global-stats').textContent = `${Number(data.totalCalls ?? 0)} calls · ${Number(data.uniqueCallers ?? 0)} callers`;
  } catch {
    /* ignore */
  }
}

async function triggerOutboundCall(ev: Event): Promise<void> {
  ev.preventDefault();
  if (!outboundEnabled || outboundBusy) return;
  const to = $<HTMLInputElement>('outbound-to').value.trim();
  const token = $<HTMLInputElement>('outbound-token').value.trim();
  if (!/^\+[1-9]\d{7,14}$/.test(to)) {
    setOutboundFeedback('err', 'Use E.164 format, e.g. +14155550199 or +84836293868.');
    return;
  }
  outboundBusy = true;
  syncOutboundControls();
  setOutboundFeedback('info', `Patching Sub-Station 9 trunk to ${to}…`);
  try {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (token) headers['X-Line9-Token'] = token;
    const res = await fetch('/api/outbound-call', {
      method: 'POST',
      headers,
      body: JSON.stringify(token ? { to, token } : { to }),
    });
    const data = (await res.json().catch(() => ({}))) as {
      ok?: boolean;
      error?: string;
      pairingCode?: string;
      toMasked?: string;
    };
    if (!res.ok || !data.ok) {
      setOutboundFeedback('err', data.error || `Outbound failed (HTTP ${res.status})`);
      return;
    }
    const code = String(data.pairingCode ?? '').replace(/[^A-Za-z0-9]/g, '').toUpperCase().slice(0, 12);
    setOutboundFeedback('ok', `Ringing ${data.toMasked ?? to} · Paired code ${code}`);
    if (code) {
      activePairCode = code;
      const u = new URL(location.href);
      u.searchParams.set('code', code);
      history.replaceState(null, '', u.toString());
      connect();
    }
  } catch (err) {
    setOutboundFeedback('err', `Network error: ${(err as Error).message}`);
  } finally {
    outboundBusy = false;
    syncOutboundControls();
  }
}

// ------------------------------------------------------------------------------------------------
// Controls & CRT Oscilloscope Canvas
// ------------------------------------------------------------------------------------------------

function syncControls(): void {
  const live = simulate && simReady && callLive;
  $('phone-card').hidden = !simulate;
  $<HTMLButtonElement>('btn-start').disabled = !(simulate && simReady) || callLive;
  $<HTMLButtonElement>('btn-redial').disabled = !(simulate && simReady) || callLive;
  $<HTMLButtonElement>('btn-hangup').disabled = !live;
  $<HTMLButtonElement>('btn-send').disabled = !live;
  $<HTMLInputElement>('sim-input').disabled = !live;
  document.querySelectorAll<HTMLButtonElement>('.key, .chip').forEach((b) => (b.disabled = !live));
}

function pressKey(digit: string): void {
  if (!digit) return;
  const key = document.querySelector<HTMLElement>(`.key[data-digit="${CSS.escape(digit)}"]`);
  if (!key) return;
  key.classList.add('pressed');
  window.setTimeout(() => key.classList.remove('pressed'), 500);
}

function wireControls(): void {
  $('btn-start').addEventListener('click', () => send({ type: 'sim.start' }));
  $('btn-redial').addEventListener('click', () => send({ type: 'sim.redial' }));
  $('btn-hangup').addEventListener('click', () => send({ type: 'sim.hangup' }));
  $('btn-bargein').addEventListener('click', () => send({ type: 'sim.bargein' }));
  $('outbound-form').addEventListener('submit', (e) => void triggerOutboundCall(e));
  $('btn-sfx').addEventListener('click', () => {
    sfxAudioEnabled = !sfxAudioEnabled;
    const btn = $('btn-sfx');
    btn.setAttribute('aria-pressed', String(sfxAudioEnabled));
    btn.textContent = sfxAudioEnabled ? '🔊 SFX ON' : '🔇 SFX OFF';
  });

  const input = $<HTMLInputElement>('sim-input');
  const submit = () => {
    const text = input.value.trim();
    if (!text) return;
    send({ type: 'sim.say', text });
    input.value = '';
  };
  $('btn-send').addEventListener('click', submit);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') submit();
  });
  document.querySelectorAll<HTMLElement>('.chip[data-say]').forEach((chip) =>
    chip.addEventListener('click', () => {
      const text = chip.dataset.say ?? '';
      if (text) send({ type: 'sim.say', text });
    })
  );
  document.querySelectorAll<HTMLElement>('.key').forEach((key) =>
    key.addEventListener('click', () => {
      const digit = key.dataset.digit ?? '';
      pressKey(digit);
      send({ type: 'sim.dtmf', digit });
    })
  );
}

function tickTimer(): void {
  if (!call || !callLive) return;
  const s = Math.floor(Math.max(0, Date.now() - call.startedAt) / 1000);
  $('timer').textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

function startOscilloscope(): void {
  const canvas = $<HTMLCanvasElement>('scope');
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  let phase = 0;

  const draw = () => {
    const w = canvas.width;
    const h = canvas.height;
    ctx.fillStyle = '#030704';
    ctx.fillRect(0, 0, w, h);

    // Subtle retro grid
    ctx.strokeStyle = 'rgba(57, 229, 140, 0.1)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, h / 2);
    ctx.lineTo(w, h / 2);
    for (let x = 64; x < w; x += 64) {
      ctx.moveTo(x, 0);
      ctx.lineTo(x, h);
    }
    ctx.stroke();

    const dead = currentBattery <= 0 && !callLive;
    const amp = dead ? 1 : (callLive ? 10 : 3) + activeSpeakingPulse * 18 + (currentPanic / 100) * 10;
    const stroke = currentPanic >= 75 ? '#ff5c6c' : currentPanic >= 50 ? '#f5b942' : '#39e58c';

    ctx.strokeStyle = stroke;
    ctx.lineWidth = 2;
    ctx.beginPath();
    for (let x = 0; x < w; x++) {
      const u = x / w;
      const jitter = currentPanic >= 50 ? (Math.sin(x * 0.7 + phase * 9) * (currentPanic / 100) * 6) : 0;
      const y =
        h / 2 +
        Math.sin(u * Math.PI * 8 + phase) * amp * Math.sin(u * Math.PI) +
        Math.cos(u * Math.PI * 19 - phase * 2.1) * (amp * 0.25) +
        jitter;
      if (x === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();

    phase += callLive ? 0.14 : 0.04;
    activeSpeakingPulse *= 0.94;
    requestAnimationFrame(draw);
  };
  requestAnimationFrame(draw);
}

// ------------------------------------------------------------------------------------------------

wireControls();
syncControls();
syncOutboundControls();
void loadStats();
startOscilloscope();
window.setInterval(tickTimer, 250);
void loadPublicConfig().finally(connect);
