import { randomBytes } from 'node:crypto';
import type { RequestHandler } from 'express';
import { z } from 'zod';
import { hashPhone } from '../game/callerMemory.js';
import { isSameOrigin } from '../server/origin.js';
import { isAllowedDestination, maskPhone } from './rateLimit.js';
import { resolvePublicBaseUrl, secureEqual } from './signature.js';
import { activeCapacity, type Runtime } from './routes.js';

export function outboundEnabled(env: NodeJS.ProcessEnv): boolean {
  if (env.ENABLE_OUTBOUND_CALLS !== '1' || !env.TWILIO_ACCOUNT_SID || !env.TWILIO_AUTH_TOKEN || !env.TWILIO_PHONE_NUMBER) return false;
  try { if (new URL(env.PUBLIC_BASE_URL ?? '').protocol !== 'https:') return false; } catch { return false; }
  return env.NODE_ENV !== 'production' || Boolean(env.OUTBOUND_ACCESS_TOKEN?.trim());
}

export function extractAccessToken(request: Parameters<RequestHandler>[0], bodyToken?: string): string {
  const authHeader = request.get('Authorization') ?? '';
  const bearer = /^Bearer\s+(\S+)$/i.exec(authHeader.trim())?.[1] ?? '';
  return bearer || request.get('X-Line9-Token') || bodyToken || '';
}

export function newPairingCode(existingCodes: string[] = []): string {
  const used = new Set(existingCodes.map(code => code.toUpperCase()));
  for (let attempt = 0; attempt < 64; attempt++) {
    const code = randomBytes(4).toString('hex').toUpperCase();
    if (!used.has(code)) return code;
  }
  throw new Error('No pairing codes available');
}

export async function twilioPost(runtime: Pick<Runtime, 'env' | 'fetch'>, resource: 'Calls' | 'Messages', params: Record<string, string>): Promise<{ sid: string }> {
  const env = runtime.env;
  const response = await runtime.fetch(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(env.TWILIO_ACCOUNT_SID ?? '')}/${resource}.json`, {
    method: 'POST', headers: {
      Authorization: `Basic ${Buffer.from(`${env.TWILIO_ACCOUNT_SID}:${env.TWILIO_AUTH_TOKEN}`).toString('base64')}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    }, body: new URLSearchParams(params).toString(), signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) throw new Error(`Twilio ${resource} request failed (${response.status})`);
  return z.object({ sid: z.string().min(1) }).parse(await response.json());
}

const outboundSchema = z.object({ to: z.string().max(20), token: z.string().max(512).optional() }).strict();

export function outboundHandler(runtime: Runtime): RequestHandler {
  return async (request, response) => {
    if (!isSameOrigin(request, runtime.env.PUBLIC_BASE_URL)) { response.status(403).json({ ok: false, error: 'Origin rejected' }); return; }
    if (!outboundEnabled(runtime.env)) { response.status(503).json({ ok: false, error: 'Outbound calls are disabled' }); return; }
    const parsed = outboundSchema.safeParse(request.body);
    if (!parsed.success) { response.status(400).json({ ok: false, error: 'Invalid request' }); return; }
    const expectedToken = runtime.env.OUTBOUND_ACCESS_TOKEN;
    const token = extractAccessToken(request, parsed.data.token);
    if (expectedToken && !secureEqual(expectedToken, token)) { response.status(401).json({ ok: false, error: 'Access token required' }); return; }
    const to = parsed.data.to;
    if (!isAllowedDestination(to)) { response.status(400).json({ ok: false, error: 'Destination is not allowed' }); return; }
    if (activeCapacity(runtime) >= runtime.maxActiveCalls) { response.status(503).json({ ok: false, error: 'All circuits are busy' }); return; }
    if (!runtime.limiter.take(to, request.ip ?? request.socket.remoteAddress ?? 'unknown')) { response.status(429).json({ ok: false, error: 'Call limit reached' }); return; }
    runtime.outboundInFlight++;
    try {
      const result = await twilioPost(runtime, 'Calls', {
        To: to, From: runtime.env.TWILIO_PHONE_NUMBER ?? '',
        Url: `${resolvePublicBaseUrl(runtime.env, request)}/twilio/voice`, Method: 'POST',
        TimeLimit: String(Math.ceil(runtime.maxCallMs / 1000)),
      });
      const pairingCode = newPairingCode([...runtime.bindings.values()].map(binding => binding.pairingCode).concat(runtime.hub.pairingCodes()));
      // Webhooks can arrive before the REST response. Preserve their existing pairing.
      const existing = runtime.bindings.get(result.sid);
      if (!existing) runtime.bindings.set(result.sid, {
        callerHash: hashPhone(to, runtime.env.CALLER_HASH_SALT ?? runtime.env.MEMORY_SALT ?? ''),
        pairingCode, to, from: runtime.env.TWILIO_PHONE_NUMBER ?? '', expiresAt: runtime.clock() + 300_000,
      });
      response.json({ ok: true, callSid: result.sid, pairingCode: existing?.pairingCode ?? pairingCode,
        toMasked: maskPhone(to), fromMasked: maskPhone(runtime.env.TWILIO_PHONE_NUMBER ?? '') });
    } catch { response.status(502).json({ ok: false, error: 'The call could not be placed' }); }
    finally { runtime.outboundInFlight--; }
  };
}
