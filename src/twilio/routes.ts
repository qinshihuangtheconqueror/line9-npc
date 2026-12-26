import express, { type Express } from 'express';
import type { CallerMemory } from '../game/callerMemory.js';
import type { NpcEngine } from '../voice/npcEngine.js';
import type { CallSession } from './relay.js';
import type { NpcSimulator, WatchHub } from './simulator.js';
import { maskPhone, type OutboundRateLimiter } from './rateLimit.js';
import { extractAccessToken, outboundHandler } from './outbound.js';
import { secureEqual } from './signature.js';
import { voiceWebhook } from './webhook.js';

export interface CallBinding {
  callerHash: string;
  pairingCode: string;
  to: string;
  from: string;
  expiresAt: number;
}

export interface Runtime {
  env: NodeJS.ProcessEnv;
  fetch: typeof globalThis.fetch;
  memory: CallerMemory;
  npc: NpcEngine;
  clock: () => number;
  hub: WatchHub;
  limiter: OutboundRateLimiter;
  smsLimiter: OutboundRateLimiter;
  activeCalls: Map<string, CallSession>;
  activeSimulators: Set<NpcSimulator>;
  bindings: Map<string, CallBinding>;
  completedCalls: Map<string, number>;
  outboundInFlight: number;
  maxActiveCalls: number;
  maxSimulators: number;
  maxCallMs: number;
  endDelayMs?: number;
}

export function activeCapacity(runtime: Runtime): number {
  const now = runtime.clock();
  for (const [id, binding] of runtime.bindings) if (binding.expiresAt <= now && !runtime.activeCalls.has(id)) runtime.bindings.delete(id);
  for (const [id, at] of runtime.completedCalls) if (at < now - 86_400_000) runtime.completedCalls.delete(id);
  let count = runtime.outboundInFlight;
  for (const session of runtime.activeCalls.values()) if (!session.simulated) count++;
  for (const id of runtime.bindings.keys()) if (!runtime.activeCalls.has(id)) count++;
  return count;
}

export function mountTwilioRoutes(app: Express, runtime: Runtime): void {
  app.post('/twilio/voice', express.urlencoded({ extended: false, limit: '16kb', parameterLimit: 32 }), voiceWebhook(runtime));
  app.post('/api/outbound-call', express.json({ limit: '4kb' }), outboundHandler(runtime));
  // Authenticated operator endpoint to discover pairing codes for inbound PSTN calls without exposing raw phone numbers.
  app.get('/api/active-calls', (request, response) => {
    const expectedToken = runtime.env.OUTBOUND_ACCESS_TOKEN?.trim();
    if (!expectedToken) { response.status(503).json({ ok: false, error: 'Operator token not configured' }); return; }
    const token = extractAccessToken(request);
    if (!secureEqual(expectedToken, token)) { response.status(401).json({ ok: false, error: 'Access token required' }); return; }
    const calls = [...runtime.activeCalls.values()]
      .filter(session => !session.simulated)
      .map(session => ({
        callId: session.callId,
        pairingCode: session.binding.pairingCode,
        fromMasked: maskPhone(session.binding.to),
        line: session.state.line,
      }));
    response.json({ ok: true, calls });
  });
}
