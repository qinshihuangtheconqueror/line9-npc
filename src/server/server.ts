import 'dotenv/config';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { existsSync } from 'node:fs';
import express, { type ErrorRequestHandler } from 'express';
import { WebSocketServer } from 'ws';
import { getSfxWav, isSfxName } from '../audio/wavSynth.js';
import { CallerMemory } from '../game/callerMemory.js';
import { NpcEngine, type NpcClient } from '../voice/npcEngine.js';
import { outboundEnabled } from '../twilio/outbound.js';
import { OutboundRateLimiter } from '../twilio/rateLimit.js';
import { attachRelay } from '../twilio/relay.js';
import { mountTwilioRoutes, type Runtime } from '../twilio/routes.js';
import { smsEpilogueEnabled } from '../twilio/smsEpilogue.js';
import { simulatorEnabled, NpcSimulator, WatchHub } from '../twilio/simulator.js';
import { validateTwilioWebSocketSignature } from '../twilio/signature.js';
import { isSameOrigin } from './origin.js';

function positiveInteger(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function nonNegativeInteger(value: string | undefined): number | undefined {
  if (value === undefined || value === '') return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined;
}

function clientIp(request: http.IncomingMessage, trustProxy: number): string {
  if (trustProxy > 0) {
    const forwarded = request.headers['x-forwarded-for'];
    const raw = Array.isArray(forwarded) ? forwarded[0] : forwarded;
    const parts = (raw ?? '').split(',').map(part => part.trim()).filter(Boolean);
    if (parts.length > 0) return parts[Math.max(0, parts.length - trustProxy)];
  }
  return request.socket.remoteAddress ?? 'unknown';
}

export function createServer(options: {
  env?: NodeJS.ProcessEnv; fetch?: typeof globalThis.fetch; memory?: CallerMemory; clock?: () => number;
  npcClient?: NpcClient; npc?: NpcEngine; endDelayMs?: number;
} = {}) {
  const env = { ...(options.env ?? process.env) }, clock = options.clock ?? Date.now;
  if (env.NODE_ENV === 'production' && env.TWILIO_SKIP_SIGNATURE === '1') throw new Error('TWILIO_SKIP_SIGNATURE is forbidden in production');
  if (env.NODE_ENV === 'production' && !(env.CALLER_HASH_SALT?.trim() || env.MEMORY_SALT?.trim())) {
    throw new Error('CALLER_HASH_SALT is required in production');
  }
  if (env.NODE_ENV === 'production' && env.TWILIO_AUTH_TOKEN?.trim()) {
    let validPublicUrl = false;
    try { validPublicUrl = new URL(env.PUBLIC_BASE_URL ?? '').protocol === 'https:'; } catch { validPublicUrl = false; }
    if (!validPublicUrl) throw new Error('PUBLIC_BASE_URL (https://) is required in production when Twilio is configured');
  }
  const app = express();
  app.disable('x-powered-by');
  const proxyHops = Number(env.TRUST_PROXY ?? '0');
  const safeProxyHops = Number.isSafeInteger(proxyHops) && proxyHops >= 0 ? proxyHops : 0;
  if (safeProxyHops >= 0) app.set('trust proxy', safeProxyHops);
  const envEndDelay = nonNegativeInteger(env.END_DELAY_MS);
  const endDelayMs = options.endDelayMs ?? envEndDelay ?? (env.NODE_ENV === 'test' ? 0 : undefined);
  const runtime: Runtime = {
    env, clock, fetch: options.fetch ?? globalThis.fetch,
    memory: options.memory ?? new CallerMemory({ file: env.MEMORY_FILE ?? '', clock }),
    npc: options.npc ?? new NpcEngine({ env, client: options.npcClient }), hub: new WatchHub(clock),
    limiter: new OutboundRateLimiter(clock), smsLimiter: new OutboundRateLimiter(clock),
    activeCalls: new Map(), activeSimulators: new Set(), bindings: new Map(), completedCalls: new Map(),
    outboundInFlight: 0, maxActiveCalls: positiveInteger(env.MAX_ACTIVE_CALLS, 8),
    maxSimulators: positiveInteger(env.MAX_SIMULATORS, 4),
    maxCallMs: positiveInteger(env.MAX_CALL_MS, 300_000),
    endDelayMs,
  };
  const watchAttempts = new Map<string, number[]>();
  const allowWatchUpgrade = (ip: string): boolean => {
    const now = clock(), windowStart = now - 60_000;
    const recent = (watchAttempts.get(ip) ?? []).filter(at => at > windowStart);
    if (recent.length >= 25) { watchAttempts.set(ip, recent); return false; }
    recent.push(now);
    watchAttempts.set(ip, recent);
    if (watchAttempts.size > 500) {
      for (const [key, times] of watchAttempts) if (!times.some(at => at > windowStart)) watchAttempts.delete(key);
    }
    return true;
  };
  const server = http.createServer(app);
  const relayWss = new WebSocketServer({ noServer: true, maxPayload: 16_384 });
  const watchWss = new WebSocketServer({ noServer: true, maxPayload: 8192 });
  mountTwilioRoutes(app, runtime);
  app.get('/health', (_request, response) => {
    let realCalls = 0;
    for (const session of runtime.activeCalls.values()) if (!session.simulated) realCalls++;
    response.json({
      ok: true, service: 'line9-npc', activeCalls: realCalls,
      activeSimulators: runtime.activeSimulators.size, hasGeminiKey: Boolean(env.GEMINI_API_KEY),
    });
  });
  app.get('/api/config', (_request, response) => response.json({
    ok: true, simulatorEnabled: simulatorEnabled(env), outboundEnabled: outboundEnabled(env),
    outboundTokenRequired: env.NODE_ENV === 'production' || Boolean(env.OUTBOUND_ACCESS_TOKEN),
    smsEpilogueEnabled: smsEpilogueEnabled(env), hotlineNumber: env.TWILIO_PHONE_NUMBER ?? '',
  }));
  app.get('/api/stats', (_request, response) => response.json({ ok: true, ...runtime.memory.stats() }));
  app.get('/sfx/:name.wav', (request, response) => {
    if (!isSfxName(request.params.name)) { response.sendStatus(404); return; }
    response.type('audio/wav').set('Cache-Control', 'public, max-age=86400').send(getSfxWav(request.params.name));
  });
  const publicDirectory = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../dist/public');
  const builtPublicDirectory = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../public');
  const staticDirectory = existsSync(builtPublicDirectory) ? builtPublicDirectory : publicDirectory;
  if (existsSync(staticDirectory)) {
    app.use(express.static(staticDirectory));
    app.get('/watch', (_request, response) => response.sendFile(path.join(staticDirectory, 'index.html')));
  }
  const errorHandler: ErrorRequestHandler = (error: unknown, _request, response, _next) => {
    const tooLarge = typeof error === 'object' && error !== null && 'type' in error && error.type === 'entity.too.large';
    response.status(tooLarge ? 413 : 400).json({ ok: false, error: tooLarge ? 'Request too large' : 'Invalid request' });
  };
  app.use(errorHandler);
  server.on('upgrade', (request, socket, head) => {
    const reject = (status: string) => { socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`); };
    let url: URL;
    try { url = new URL(request.url ?? '/', 'http://localhost'); } catch { reject('400 Bad Request'); return; }
    if (url.pathname === '/twilio/relay' || url.pathname === '/twilio/relay/') {
      const signature = request.headers['x-twilio-signature'];
      if (!validateTwilioWebSocketSignature({ env, request, signature: typeof signature === 'string' ? signature : undefined })) { reject('403 Forbidden'); return; }
      relayWss.handleUpgrade(request, socket, head, ws => attachRelay(ws, runtime));
    } else if (url.pathname === '/ws/watch') {
      const ip = clientIp(request, safeProxyHops);
      if (!allowWatchUpgrade(ip)) { reject('429 Too Many Requests'); return; }
      if (!isSameOrigin(request, env.PUBLIC_BASE_URL, { requireOrigin: env.NODE_ENV === 'production' })) { reject('403 Forbidden'); return; }
      const code = (url.searchParams.get('code') ?? '').trim();
      const hasValidCode = /^[A-Za-z0-9]{4,12}$/.test(code);
      if (code && !hasValidCode) { reject('400 Bad Request'); return; }
      const wantSim = !hasValidCode && url.searchParams.get('simulate') === '1';
      if (wantSim && !simulatorEnabled(env)) { reject('403 Forbidden'); return; }
      if (wantSim) {
        const sameIpSims = [...runtime.activeSimulators].filter(sim => sim.ip === ip).length;
        if (runtime.activeSimulators.size >= runtime.maxSimulators || sameIpSims >= 2) {
          reject('429 Too Many Requests'); return;
        }
      }
      watchWss.handleUpgrade(request, socket, head, ws => {
        ws.on('error', () => {});
        if (hasValidCode) {
          const unsubscribe = runtime.hub.subscribe(ws, code);
          ws.on('close', unsubscribe);
        } else if (wantSim) {
          new NpcSimulator(ws, runtime, ip);
        } else {
          ws.send(JSON.stringify({ type: 'standby' }));
        }
      });
    } else reject('404 Not Found');
  });
  const close = async (): Promise<void> => {
    for (const session of [...runtime.activeCalls.values()]) session.dispose('Server shutdown');
    for (const socket of [...relayWss.clients, ...watchWss.clients]) socket.terminate();
    relayWss.close(); watchWss.close();
    if (server.listening) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  };
  return { app, server, runtime, hub: runtime.hub, memory: runtime.memory, close };
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const instance = createServer();
  const port = positiveInteger(process.env.PORT, 3200);
  instance.server.listen(port, () => process.stdout.write(`LINE 9 listening on port ${port}\n`));
  const shutdown = () => { void instance.close().then(() => { process.exitCode = 0; }); };
  process.once('SIGINT', shutdown); process.once('SIGTERM', shutdown);
}
