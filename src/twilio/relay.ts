import type { WebSocket } from 'ws';
import { z } from 'zod';
import { createInitialGameState, processBargeIn, processCallerTurn, processDtmfDigit, processHangup } from '../game/engine.js';
import { buildReturningGreeting, CLUE_DEFS, ENDING_META, LINE_SPEAKERS, OPENING_GREETING_FIRST_CALL } from '../game/script.js';
import type { GameState, GameTransitionResult, WatchEventInput } from '../game/types.js';
import { normalizeSpokenText } from '../voice/npcEngine.js';
import { maskPhone } from './rateLimit.js';
import { resolvePublicBaseUrl } from './signature.js';
import { sendSmsEpilogue } from './smsEpilogue.js';
import type { CallBinding, Runtime } from './routes.js';

export type RelayFrame =
  | { type: 'text'; token: string; last: boolean; interruptible: true }
  | { type: 'play'; source: string; interruptible: true }
  | { type: 'sendDigits'; digits: string }
  | { type: 'end'; handoffData: string };

export class CallSession {
  state: GameState;
  private ended = false;
  private readonly startedAt: number;
  private readonly timer: ReturnType<typeof setTimeout>;
  private endTimer: ReturnType<typeof setTimeout> | undefined;
  private generation: AbortController | undefined;
  private lastInterruptAt = -Infinity;
  private readonly latencies: number[] = [];

  constructor(
    private readonly runtime: Runtime,
    readonly callId: string,
    readonly binding: CallBinding,
    private readonly send: (frame: RelayFrame) => void,
    readonly simulated = false,
  ) {
    const history = runtime.memory.get(binding.callerHash);
    this.state = createInitialGameState(callId, binding.callerHash, history);
    runtime.memory.recordCallStart(binding.callerHash);
    this.startedAt = runtime.clock();
    runtime.activeCalls.set(callId, this);
    runtime.hub.register(callId, binding.pairingCode);
    this.timer = setTimeout(() => this.hangup('Maximum call duration reached'), runtime.maxCallMs);
    this.timer.unref();
  }

  start(speakGreeting = true): void {
    this.emit({ type: 'call_started', callId: this.callId,
      from: this.simulated ? 'SIM-CALLER' : maskPhone(this.binding.to),
      to: this.simulated ? 'LINE 9 · 1994' : (this.binding.from || 'LINE 9'),
      pairingCode: this.binding.pairingCode, startedAt: new Date(this.startedAt).toISOString(), simulated: this.simulated,
      returningCaller: this.state.returningCaller, priorCallCount: this.state.priorCallCount, priorEndings: this.state.priorEndings,
      maxCallMs: this.runtime.maxCallMs });
    const history = this.runtime.memory.get(this.binding.callerHash);
    const greeting = this.state.returningCaller && history ? buildReturningGreeting({ ...history, callCount: this.state.priorCallCount }) : OPENING_GREETING_FIRST_CALL;
    if (speakGreeting) this.text(greeting, true);
    this.transcript('npc', greeting);
    this.publishState();
  }

  async say(text: string): Promise<void> {
    if (this.ended) return;
    this.abortGeneration();
    const result = processCallerTurn(this.state, text);
    this.transcript('caller', text);
    this.apply(result);
    if (this.ended) return;
    if (result.directSpeech) { this.speak(result.directSpeech); return; }
    const controller = new AbortController();
    this.generation = controller;
    const epoch = this.state.epoch;
    const start = this.runtime.clock();
    let first = true, spoken = '';
    try {
      const fallbackOnly = this.simulated && this.runtime.env.SIMULATOR_USE_GEMINI !== '1';
      for await (const token of this.runtime.npc.stream(this.state, text, result.newClues, controller.signal, { fallbackOnly })) {
        if (controller.signal.aborted || this.ended || this.state.epoch !== epoch) return;
        if (first) {
          first = false;
          this.latencies.push(Math.max(0, this.runtime.clock() - start));
          const sorted = [...this.latencies].sort((a, b) => a - b);
          this.emit({ type: 'latency', callId: this.callId, p50Ms: sorted[Math.floor((sorted.length - 1) / 2)],
            lastMs: this.latencies[this.latencies.length - 1], turns: this.latencies.length });
        }
        spoken += token;
        this.text(token, false);
      }
      if (!controller.signal.aborted && !this.ended && this.state.epoch === epoch) {
        this.text('', true);
        if (spoken) this.transcript('npc', spoken);
      }
    } finally { if (this.generation === controller) this.generation = undefined; }
  }

  dtmf(digit: string): void {
    if (this.ended) return;
    this.abortGeneration();
    const previousLine = this.state.line;
    const result = processDtmfDigit(this.state, digit);
    this.apply(result);
    this.emit({ type: 'dtmf', callId: this.callId, digit, buffer: this.state.keypadBuffer, note: result.directSpeech ?? '' });
    if (this.ended) return;
    if (result.directSpeech) this.speak(result.directSpeech);
    else if (this.state.line !== previousLine) this.speak(LINE_SPEAKERS[this.state.line].greeting);
    else if (digit === '*') this.speak(this.state.breakerLit ? 'The breaker catches. I can read the wall: three, eight, one. Pound opens code entry; pound again submits.' : 'The breaker drops back into darkness.');
  }

  interrupt(spokenSoFar = ''): void {
    if (this.ended) return;
    this.abortGeneration();
    const now = this.runtime.clock();
    const oldPanic = this.state.panic;
    if (!this.simulated && now - this.lastInterruptAt < 1500) {
      this.state = { ...this.state, epoch: this.state.epoch + 1 };
      this.publishState();
    } else {
      this.lastInterruptAt = now;
      // Avoid playing static over a real caller's active voice on PSTN; /watch still gets sfx_played.
      this.apply(processBargeIn(this.state, spokenSoFar), { suppressRelaySfx: !this.simulated });
    }
    this.emit({ type: 'interrupted', callId: this.callId, epoch: this.state.epoch,
      spokenSoFar, panicDelta: this.state.panic - oldPanic });
  }

  hangup(reason?: string, immediateEnd = false): void {
    if (this.ended) return;
    const result = processHangup(this.state);
    if (reason) result.state.endingReason = reason;
    this.apply(result, { immediateEnd });
  }

  dispose(reason?: string): void {
    if (this.endTimer) { clearTimeout(this.endTimer); this.endTimer = undefined; }
    this.hangup(reason, true);
  }

  private apply(result: GameTransitionResult, options: { suppressRelaySfx?: boolean; immediateEnd?: boolean } = {}): void {
    this.state = result.state;
    const baseUrl = resolvePublicBaseUrl(this.runtime.env);
    for (const sfx of result.sfx) {
      if (!options.suppressRelaySfx) {
        this.send({ type: 'play', source: `${baseUrl}/sfx/${sfx}.wav`, interruptible: true });
      }
      this.emit({ type: 'sfx_played', callId: this.callId, sfx, reason: result.systemNote ?? 'Switchboard action' });
    }
    if (result.sendDigits) this.send({ type: 'sendDigits', digits: result.sendDigits });
    this.publishState();
    if (result.endingTriggered) this.finish(Boolean(options.immediateEnd));
  }

  private finish(immediateEnd = false): void {
    const ending = this.state.ending;
    if (this.ended || !ending) return;
    this.ended = true;
    this.abortGeneration();
    clearTimeout(this.timer);
    this.runtime.activeCalls.delete(this.callId);
    this.runtime.bindings.delete(this.callId);
    this.runtime.completedCalls.set(this.callId, this.runtime.clock());
    this.runtime.memory.recordEnding(this.state.callerHash, ending, this.state.trust);
    const meta = ENDING_META[ending];
    this.emit({ type: 'ending_unlocked', callId: this.callId, ending, title: meta.title, summary: meta.summary,
      trust: this.state.trust, panic: this.state.panic, battery: this.state.battery, cluesFound: this.state.clues.length });
    this.speak(meta.spokenClosing);
    const endFrame: RelayFrame = { type: 'end', handoffData: JSON.stringify({ ending, reason: this.state.endingReason }) };
    const delayMs = this.simulated || immediateEnd
      ? 0
      : typeof this.runtime.endDelayMs === 'number'
        ? Math.max(0, this.runtime.endDelayMs)
        : Math.min(9000, Math.max(2500, Math.ceil(meta.spokenClosing.length * 65) + 1200));
    if (delayMs === 0) {
      this.send(endFrame);
    } else {
      // Hold ConversationRelay open long enough for Twilio to finish speaking the closing line & SFX.
      this.endTimer = setTimeout(() => {
        this.endTimer = undefined;
        this.send(endFrame);
      }, delayMs);
      this.endTimer.unref();
    }
    this.emit({ type: 'call_ended', callId: this.callId, reason: this.state.endingReason, durationMs: this.runtime.clock() - this.startedAt });
    if (this.simulated) {
      this.emit({ type: 'sms_epilogue', callId: this.callId, status: 'skipped', reason: 'Simulated call' });
    } else if (ending === 'SILENT_DISCONNECT' || this.state.turn < 2) {
      this.emit({ type: 'sms_epilogue', callId: this.callId, status: 'skipped', toMasked: maskPhone(this.binding.to), reason: 'Short or severed call' });
    } else {
      void sendSmsEpilogue(this.runtime, this.callId, this.binding.to, ending);
    }
  }

  private abortGeneration(): void { this.generation?.abort(); this.generation = undefined; }
  private emit(event: WatchEventInput): void { this.runtime.hub.emit(event); }
  private text(token: string, last: boolean): void { this.send({ type: 'text', token, last, interruptible: true }); }
  private speak(text: string): void { const spoken = normalizeSpokenText(text); this.text(spoken, true); this.transcript('npc', spoken); }
  private transcript(role: 'caller' | 'npc' | 'system', text: string): void {
    this.emit({ type: 'transcript', callId: this.callId, role, speaker: role === 'npc' ? LINE_SPEAKERS[this.state.line].name : role,
      line: this.state.line, text, final: true, epoch: this.state.epoch });
  }
  private publishState(): void {
    const { callerHash: _privateHash, ...state } = this.state;
    this.emit({ type: 'state_updated', callId: this.callId, state, cluesDetailed: CLUE_DEFS.filter(clue => state.clues.includes(clue.id)) });
  }
}

const relayMessageSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('setup'), callSid: z.string().min(1).max(128), from: z.string().optional(), to: z.string().optional(),
    direction: z.string().optional(), customParameters: z.record(z.string(), z.string()).default({}) }),
  z.object({ type: z.literal('prompt'), voicePrompt: z.string().max(4000), last: z.boolean().default(true) }),
  z.object({ type: z.literal('interrupt'), utteranceUntilInterrupt: z.string().max(4000).default(''), durationUntilInterruptMs: z.number().optional() }),
  z.object({ type: z.literal('dtmf'), digit: z.string().regex(/^[0-9*#]$/) }),
  z.object({ type: z.literal('error'), description: z.string().max(4000) }),
]);

export function attachRelay(socket: WebSocket, runtime: Runtime): void {
  let session: CallSession | undefined, partialPrompt = '';
  const setupTimer = setTimeout(() => socket.close(1008, 'Setup required'), 10_000);
  setupTimer.unref();
  socket.on('message', raw => {
    try {
      const message = relayMessageSchema.parse(JSON.parse(raw.toString()));
      if (message.type === 'setup') {
        if (session) { socket.close(1008, 'Already set up'); return; }
        const binding = runtime.bindings.get(message.callSid);
        if (!binding || binding.expiresAt <= runtime.clock() || runtime.activeCalls.has(message.callSid) || runtime.completedCalls.has(message.callSid)
          || (message.customParameters.callerHash && message.customParameters.callerHash !== binding.callerHash)
          || (message.customParameters.pairingCode && message.customParameters.pairingCode !== binding.pairingCode)) {
          socket.close(1008, 'Unknown call'); return;
        }
        clearTimeout(setupTimer);
        session = new CallSession(runtime, message.callSid, binding, frame => {
          if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(frame));
        });
        session.start(false); // TwiML's welcomeGreeting is already speaking.
      } else if (!session) socket.close(1008, 'Setup required');
      else if (message.type === 'prompt') {
        partialPrompt += message.voicePrompt;
        if (partialPrompt.length > 4000) { socket.close(1009, 'Prompt too long'); return; }
        if (message.last) {
          const text = partialPrompt; partialPrompt = '';
          void session.say(text).catch(() => session?.hangup('Voice generation failed'));
        }
      } else if (message.type === 'dtmf') session.dtmf(message.digit);
      else if (message.type === 'interrupt') { partialPrompt = ''; session.interrupt(message.utteranceUntilInterrupt); }
      else if (message.type === 'error') session.hangup('ConversationRelay error');
    } catch { socket.close(1008, 'Invalid relay message'); }
  });
  socket.on('close', () => { clearTimeout(setupTimer); session?.dispose(); });
  socket.on('error', () => session?.dispose('Relay disconnected'));
}
