import { randomUUID } from 'node:crypto';
import type { WebSocket } from 'ws';
import { z } from 'zod';
import { hashPhone } from '../game/callerMemory.js';
import type { WatchEvent, WatchEventInput } from '../game/types.js';
import { newPairingCode } from './outbound.js';
import { CallSession } from './relay.js';
import type { Runtime } from './routes.js';

export class WatchHub {
  private seq = 0;
  private readonly subscribers = new Map<WebSocket, string>();
  private readonly codes = new Map<string, string>();
  private readonly history = new Map<string, WatchEvent[]>();
  constructor(private readonly clock: () => number = Date.now) {}

  register(callId: string, pairingCode: string): void {
    this.codes.set(callId, pairingCode.toUpperCase());
    while (this.codes.size > 500) this.codes.delete(this.codes.keys().next().value ?? '');
  }

  pairingCodes(): string[] { return [...this.history.keys(), ...this.codes.values(), ...this.subscribers.values()]; }

  subscribe(socket: WebSocket, pairingCode: string): () => void {
    const code = pairingCode.toUpperCase();
    this.subscribers.set(socket, code);
    for (const event of this.history.get(code) ?? []) this.deliver(socket, event);
    return () => { this.subscribers.delete(socket); };
  }

  emit(input: WatchEventInput): WatchEvent {
    const event: WatchEvent = { ...input, seq: ++this.seq, ts: new Date(this.clock()).toISOString() };
    const code = this.codes.get(input.callId);
    if (code) {
      const events = input.type === 'call_started' ? [] : this.history.get(code) ?? [];
      events.push(event);
      const start = events.find(item => item.type === 'call_started');
      this.history.set(code, events.length > 150 && start ? [start, ...events.slice(-149)] : events.slice(-150));
      while (this.history.size > 200) this.history.delete(this.history.keys().next().value ?? '');
      for (const [socket, subscribedCode] of this.subscribers) if (subscribedCode === code) this.deliver(socket, event);
    }
    return event;
  }

  private deliver(socket: WebSocket, event: WatchEvent): void {
    if (socket.readyState !== socket.OPEN) return;
    if (socket.bufferedAmount > 1_048_576) { socket.close(1013, 'Watcher too slow'); return; }
    socket.send(JSON.stringify(event));
  }
}

export function simulatorEnabled(env: NodeJS.ProcessEnv): boolean {
  return env.ENABLE_SIMULATOR === '1' || env.NODE_ENV !== 'production';
}

const simulatorMessageSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('sim.start') }).strict(),
  z.object({ type: z.literal('sim.say'), text: z.string().trim().min(1).max(4000) }).strict(),
  z.object({ type: z.literal('sim.dtmf'), digit: z.string().regex(/^[0-9*#]$/) }).strict(),
  z.object({ type: z.literal('sim.bargein') }).strict(),
  z.object({ type: z.literal('sim.hangup') }).strict(),
  z.object({ type: z.literal('sim.redial') }).strict(),
]);

export class NpcSimulator {
  private session: CallSession | undefined;
  private readonly callerHash = hashPhone(randomUUID());
  private readonly pairingCode: string;
  private readonly unsubscribe: () => void;
  readonly ip: string;

  constructor(private readonly socket: WebSocket, private readonly runtime: Runtime, ip = 'unknown') {
    this.ip = ip;
    this.pairingCode = newPairingCode([...runtime.bindings.values()].map(binding => binding.pairingCode).concat(runtime.hub.pairingCodes()));
    this.unsubscribe = runtime.hub.subscribe(socket, this.pairingCode);
    runtime.activeSimulators.add(this);
    if (socket.readyState === socket.OPEN) {
      socket.send(JSON.stringify({ type: 'sim_ready', pairingCode: this.pairingCode }));
    }
    const cleanup = () => {
      runtime.activeSimulators.delete(this);
      this.session?.dispose();
      this.unsubscribe();
    };
    socket.on('message', raw => {
      try {
        const message = simulatorMessageSchema.parse(JSON.parse(raw.toString()));
        if (message.type === 'sim.start') { if (!this.session || this.session.state.ending) this.start(); }
        else if (message.type === 'sim.redial') { this.session?.dispose(); this.start(); }
        else if (message.type === 'sim.say') void this.session?.say(message.text).catch(() => this.session?.dispose('Simulator voice error'));
        else if (message.type === 'sim.dtmf') this.session?.dtmf(message.digit);
        else if (message.type === 'sim.bargein') this.session?.interrupt();
        else if (message.type === 'sim.hangup') this.session?.hangup();
      } catch { socket.close(1008, 'Invalid simulator message'); }
    });
    socket.on('close', cleanup);
    socket.on('error', cleanup);
  }

  private start(): void {
    this.session = new CallSession(this.runtime, `sim-${randomUUID()}`, {
      callerHash: this.callerHash, pairingCode: this.pairingCode, to: '', from: '', expiresAt: Infinity,
    }, () => {}, true);
    this.session.start();
  }
}
