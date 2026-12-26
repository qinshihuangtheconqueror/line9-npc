import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { z } from 'zod';
import { createServer } from '../src/server/server.js';
import { computeTwilioSignature, validateTwilioSignature } from '../src/twilio/signature.js';
import { isAllowedDestination, OutboundRateLimiter } from '../src/twilio/rateLimit.js';
import { hashPhone } from '../src/game/callerMemory.js';
import { outboundEnabled } from '../src/twilio/outbound.js';
import { sendSmsEpilogue } from '../src/twilio/smsEpilogue.js';
import { xmlEscape } from '../src/twilio/webhook.js';
import { createHmac } from 'node:crypto';

const activeServers: Array<{ close: () => Promise<void> }> = [];

function testEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    NODE_ENV: 'test',
    PUBLIC_BASE_URL: 'https://line9.example.com',
    CALLER_HASH_SALT: 'test-salt-1994',
    TWILIO_ACCOUNT_SID: 'ACtest123456',
    TWILIO_AUTH_TOKEN: 'twilio-secret-token',
    TWILIO_PHONE_NUMBER: '+14155550100',
    ENABLE_OUTBOUND_CALLS: '1',
    ENABLE_SMS_EPILOGUE: '1',
    ENABLE_SIMULATOR: '1',
    OUTBOUND_ACCESS_TOKEN: 'judge-token-1994',
    ...overrides,
  };
}

async function boot(options: Parameters<typeof createServer>[0] = {}) {
  const inst = createServer({ env: testEnv(), ...options });
  activeServers.push(inst);
  await new Promise<void>((resolve) => inst.server.listen(0, '127.0.0.1', resolve));
  const addr = inst.server.address();
  if (!addr || typeof addr === 'string') throw new Error('Expected TCP port');
  const httpBase = `http://127.0.0.1:${addr.port}`;
  const wsBase = `ws://127.0.0.1:${addr.port}`;
  return { ...inst, httpBase, wsBase };
}

const frameSchema = z.object({
  type: z.string(), callId: z.string().optional(), pairingCode: z.string().optional(),
  source: z.string().optional(), token: z.string().optional(), last: z.boolean().optional(),
  digits: z.string().optional(), handoffData: z.string().optional(), returningCaller: z.boolean().optional(),
  simulated: z.boolean().optional(), priorEndings: z.array(z.string()).optional(), ending: z.string().optional(),
  text: z.string().optional(), role: z.string().optional(), status: z.string().optional(), epoch: z.number().optional(),
  seq: z.number().optional(), state: z.object({ line: z.number(), panic: z.number(), battery: z.number(), epoch: z.number() }).passthrough().optional(),
}).passthrough();
type Frame = z.infer<typeof frameSchema>;

function waitForJson(ws: WebSocket, predicate: (msg: Frame) => boolean, timeoutMs = 4000): Promise<Frame> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { ws.off('message', onMessage); reject(new Error('Timed out waiting for WS message')); }, timeoutMs);
    const onMessage = (raw: WebSocket.RawData) => {
      const msg = frameSchema.parse(JSON.parse(raw.toString()));
      if (predicate(msg)) {
        clearTimeout(timer);
        ws.off('message', onMessage);
        resolve(msg);
      }
    };
    ws.on('message', onMessage);
  });
}

afterEach(async () => {
  for (const srv of activeServers.splice(0)) {
    await srv.close();
  }
  vi.restoreAllMocks();
});

describe('LINE 9 Twilio security, SFX, outbound toll-fraud & SMS epilogue', () => {
  it('refuses to start in production with TWILIO_SKIP_SIGNATURE=1, missing CALLER_HASH_SALT, or non-https PUBLIC_BASE_URL', () => {
    expect(() => createServer({ env: testEnv({ NODE_ENV: 'production', TWILIO_SKIP_SIGNATURE: '1' }) })).toThrow(/forbidden/i);
    expect(() => createServer({ env: testEnv({ NODE_ENV: 'production', CALLER_HASH_SALT: '' }) })).toThrow(/CALLER_HASH_SALT/i);
    expect(() => createServer({ env: testEnv({ NODE_ENV: 'production', PUBLIC_BASE_URL: 'http://insecure.example.com' }) })).toThrow(/PUBLIC_BASE_URL/i);
  });

  it('serves /health, /api/config (zero secrets), /api/stats, and valid /sfx/*.wav', async () => {
    const srv = await boot();
    const health = await fetch(`${srv.httpBase}/health`);
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({ ok: true, service: 'line9-npc', activeCalls: 0 });

    const cfg = await (await fetch(`${srv.httpBase}/api/config`)).json();
    expect(cfg).toEqual({
      ok: true,
      simulatorEnabled: true,
      outboundEnabled: true,
      outboundTokenRequired: true,
      smsEpilogueEnabled: true,
      hotlineNumber: '+14155550100',
    });
    expect(JSON.stringify(cfg)).not.toContain('twilio-secret-token');
    expect(JSON.stringify(cfg)).not.toContain('judge-token-1994');

    const wav = await fetch(`${srv.httpBase}/sfx/door-unlock.wav`);
    expect(wav.status).toBe(200);
    expect(wav.headers.get('content-type')).toContain('audio/wav');
    expect(wav.headers.get('cache-control')).toBe('public, max-age=86400');
    const bytes = Buffer.from(await wav.arrayBuffer());
    expect(bytes.toString('ascii', 0, 4)).toBe('RIFF');
    expect(bytes.toString('ascii', 8, 12)).toBe('WAVE');
    expect(await (await fetch(`${srv.httpBase}/api/stats`)).json()).toMatchObject({ ok: true, totalCalls: 0, uniqueCallers: 0 });

    expect((await fetch(`${srv.httpBase}/sfx/invalid.wav`)).status).toBe(404);
  });

  it('enforces NANP Caribbean/premium/555 and Vietnam toll-fraud destination rules', () => {
    expect(isAllowedDestination('+14152345678')).toBe(true);
    expect(isAllowedDestination('+84836293868')).toBe(true);
    expect(isAllowedDestination('+18095551234')).toBe(false); // Caribbean NANP
    expect(isAllowedDestination('+18765551234')).toBe(false); // Jamaica NANP
    expect(isAllowedDestination('+19005551234')).toBe(false); // Premium 900
    expect(isAllowedDestination('+14159761234')).toBe(false); // Premium 976
    expect(isAllowedDestination('+14155550199')).toBe(false); // Fictional 555-01xx
    expect(isAllowedDestination('+8419001234')).toBe(false);  // VN premium
    expect(isAllowedDestination('+442079460123')).toBe(false); // Outside US/CA/VN
  });

  it('validates outbound token, toll-fraud filter, rate caps, and triggers Twilio Calls REST', async () => {
    const twilioFetch = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ sid: 'CA-out-1' }, { status: 201 }));
    const srv = await boot({ fetch: twilioFetch });

    // Missing token -> 401
    const noTok = await fetch(`${srv.httpBase}/api/outbound-call`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ to: '+84836293868' }),
    });
    expect(noTok.status).toBe(401);

    // Blocked Caribbean -> 400
    const badDest = await fetch(`${srv.httpBase}/api/outbound-call`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Line9-Token': 'judge-token-1994' },
      body: JSON.stringify({ to: '+18095551234' }),
    });
    expect(badDest.status).toBe(400);

    // Valid VN number with token -> 200 + pairingCode + masked phone
    const ok = await fetch(`${srv.httpBase}/api/outbound-call`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Line9-Token': 'judge-token-1994' },
      body: JSON.stringify({ to: '+84836293868' }),
    });
    expect(ok.status).toBe(200);
    const data = await ok.json();
    expect(data).toMatchObject({ ok: true, callSid: 'CA-out-1', toMasked: '+84••••3868' });
    expect(data.pairingCode).toMatch(/^[0-9A-F]{8}$/);
    expect(twilioFetch).toHaveBeenCalledOnce();
  });

  it('accepts Authorization: Bearer token on /api/outbound-call and /api/active-calls', async () => {
    const twilioFetch = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ sid: 'CA-bearer-1' }, { status: 201 }));
    const srv = await boot({ fetch: twilioFetch });
    const out = await fetch(`${srv.httpBase}/api/outbound-call`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer judge-token-1994' },
      body: JSON.stringify({ to: '+14152345678' }),
    });
    expect(out.status).toBe(200);
    expect((await fetch(`${srv.httpBase}/api/active-calls`)).status).toBe(401);
    const active = await fetch(`${srv.httpBase}/api/active-calls`, { headers: { Authorization: 'Bearer judge-token-1994' } });
    expect(active.status).toBe(200);
    expect(await active.json()).toEqual({ ok: true, calls: [] });
  });

  it('fails closed in production when OUTBOUND_ACCESS_TOKEN is empty', async () => {
    const srv = await boot({ env: testEnv({ NODE_ENV: 'production', OUTBOUND_ACCESS_TOKEN: '' }) });
    const cfg = await (await fetch(`${srv.httpBase}/api/config`)).json();
    expect(cfg.outboundEnabled).toBe(false);
    const res = await fetch(`${srv.httpBase}/api/outbound-call`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ to: '+84836293868' }),
    });
    expect(res.status).toBe(503);
  });

  it('runs a full signed Twilio ConversationRelay call (webhook -> relay setup -> DTMF Line 2 sendDigits+play -> ending -> SMS epilogue)', async () => {
    const twilioFetch = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ sid: 'SM-epi-1' }, { status: 201 }));
    const env = testEnv();
    const srv = await boot({ env, fetch: twilioFetch });

    // Unsigned webhook -> 403
    const unsigned = await fetch(`${srv.httpBase}/twilio/voice`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ CallSid: 'CA-relay-1', From: '+84836293868', To: '+14155550100' }),
    });
    expect(unsigned.status).toBe(403);

    // Signed webhook -> 200 TwiML with ConversationRelay & parameters
    const params = { CallSid: 'CA-relay-1', From: '+84836293868', To: '+14155550100', Direction: 'inbound' };
    const voiceSig = computeTwilioSignature(env.TWILIO_AUTH_TOKEN!, 'https://line9.example.com/twilio/voice', params);
    const signed = await fetch(`${srv.httpBase}/twilio/voice`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Twilio-Signature': voiceSig },
      body: new URLSearchParams(params),
    });
    expect(signed.status).toBe(200);
    const twiml = await signed.text();
    expect(twiml).toContain('<ConversationRelay');
    expect(twiml).toContain('wss://line9.example.com/twilio/relay');
    expect(twiml).toContain('dtmfDetection="true"');
    expect(twiml).toContain('interruptible="true"');
    expect(twiml).toContain('language="en-US"');
    expect(twiml).toMatch(/welcomeGreeting="[^"]+"/);
    expect(twiml).toMatch(/name="callerHash" value="[a-f0-9]{64}"/);
    expect(twiml).not.toContain('+84836293868');

    // Wrong-scheme https:// relay signature MUST be rejected (Twilio signs wss://)
    const wrongSchemeSig = computeTwilioSignature(env.TWILIO_AUTH_TOKEN!, 'https://line9.example.com/twilio/relay', {});
    expect(await rejectedUpgrade(`${srv.wsBase}/twilio/relay`, { 'X-Twilio-Signature': wrongSchemeSig })).toBe(403);

    // Connect signed WSS /twilio/relay (exact wss:// URL matching TwiML)
    const relaySig = computeTwilioSignature(env.TWILIO_AUTH_TOKEN!, 'wss://line9.example.com/twilio/relay', {});
    const relay = new WebSocket(`${srv.wsBase}/twilio/relay`, { headers: { 'X-Twilio-Signature': relaySig } });
    await new Promise<void>((resolve) => relay.once('open', resolve));

    const frames: Frame[] = [];
    relay.on('message', (raw) => frames.push(frameSchema.parse(JSON.parse(raw.toString()))));

    relay.send(JSON.stringify({ type: 'setup', callSid: 'CA-relay-1', from: '+84836293868', to: '+14155550100' }));
    // Operator /api/active-calls returns pairingCode with masked phone only
    await vi.waitFor(async () => {
      const res = await fetch(`${srv.httpBase}/api/active-calls`, { headers: { Authorization: 'Bearer judge-token-1994' } });
      const body = await res.json();
      expect(body.calls).toHaveLength(1);
      expect(body.calls[0].pairingCode).toMatch(/^[0-9A-F]{8}$/);
      expect(body.calls[0].fromMasked).toBe('+84••••3868');
      expect(JSON.stringify(body)).not.toContain('+84836293868');
    });
    // Press 2 -> triggers Line 2 play SFX + sendDigits '409' + greeting text
    relay.send(JSON.stringify({ type: 'dtmf', digit: '2' }));
    await waitForJson(relay, (m) => m.type === 'sendDigits' && m.digits === '409');
    expect(frames.some((f) => f.type === 'play' && String(f.source).endsWith('/sfx/line-patch.wav'))).toBe(true);
    await vi.waitFor(() => expect(frames.some(frame => frame.type === 'text' && frame.last && frame.token)).toBe(true));

    // Enter # 4 0 9 # -> unlocks SECRET_EXTENSION, sends end frame + dispatches SMS epilogue!
    for (const digit of ['#', '4', '0', '9', '#']) {
      relay.send(JSON.stringify({ type: 'dtmf', digit }));
    }
    const endFrame = await waitForJson(relay, (m) => m.type === 'end');
    expect(JSON.parse(endFrame.handoffData ?? '{}').ending).toBe('SECRET_EXTENSION');

    // Give background SMS promise a tick to settle
    await vi.waitFor(() => expect(twilioFetch).toHaveBeenCalledOnce());
    const [smsUrl, smsInit] = twilioFetch.mock.calls[0];
    expect(smsUrl).toBe('https://api.twilio.com/2010-04-01/Accounts/ACtest123456/Messages.json');
    const smsForm = new URLSearchParams(String(smsInit?.body));
    expect(smsForm.get('To')).toBe('+84836293868');
    expect(smsForm.get('Body')).toContain('LINE 9');
    relay.close();
  });

  it('accepts trailing-slash wss:// Twilio WebSocket signature quirk and delays end frame after closing speech', async () => {
    const env = testEnv({ ENABLE_SMS_EPILOGUE: '0' });
    const srv = await boot({ env, endDelayMs: 60 });
    await postVoice(srv, { CallSid: 'CA-delay-1', From: '+14152345678', To: '+14155550100' });
    const slashSig = computeTwilioSignature(env.TWILIO_AUTH_TOKEN!, 'wss://line9.example.com/twilio/relay/');
    const relay = new WebSocket(`${srv.wsBase}/twilio/relay`, { headers: { 'X-Twilio-Signature': slashSig } });
    await new Promise<void>((resolve, reject) => { relay.once('open', resolve); relay.once('error', reject); });
    const timestamps: Array<{ type: string; at: number }> = [];
    relay.on('message', (raw) => {
      const msg = frameSchema.parse(JSON.parse(raw.toString()));
      timestamps.push({ type: msg.type, at: Date.now() });
    });
    relay.send(JSON.stringify({ type: 'setup', callSid: 'CA-delay-1' }));
    relay.send(JSON.stringify({ type: 'dtmf', digit: '2' }));
    await waitForJson(relay, (m) => m.type === 'sendDigits');
    for (const digit of ['#', '4', '0', '9', '#']) relay.send(JSON.stringify({ type: 'dtmf', digit }));
    await waitForJson(relay, (m) => m.type === 'end');
    const lastText = [...timestamps].reverse().find(t => t.type === 'text');
    const endMark = timestamps.find(t => t.type === 'end');
    expect(lastText && endMark && (endMark.at - lastText.at)).toBeGreaterThanOrEqual(40);
    relay.close();
  });

  it('supports interactive browser simulator with sim_ready, DTMF, barge-in, and sim.redial cross-call memory', async () => {
    const srv = await boot();
    const ws = new WebSocket(`${srv.wsBase}/ws/watch?simulate=1`);
    const ready = await waitForJson(ws, (m) => m.type === 'sim_ready');
    expect(ready.pairingCode).toMatch(/^[0-9A-F]{8}$/);

    // First simulated call
    ws.send(JSON.stringify({ type: 'sim.start' }));
    const started1 = await waitForJson(ws, (m) => m.type === 'call_started');
    expect(started1.returningCaller).toBe(false);
    expect(started1.simulated).toBe(true);

    // End call via key 9 (SILENT_DISCONNECT)
    ws.send(JSON.stringify({ type: 'sim.dtmf', digit: '9' }));
    const ended1 = await waitForJson(ws, (m) => m.type === 'ending_unlocked');
    expect(ended1.ending).toBe('SILENT_DISCONNECT');

    // Simulate same caller redialing -> returningCaller: true + priorEndings preserved!
    ws.send(JSON.stringify({ type: 'sim.redial' }));
    const started2 = await waitForJson(ws, (m) => m.type === 'call_started' && m.callId !== started1.callId);
    expect(started2.returningCaller).toBe(true);
    expect(started2.priorEndings).toContain('SILENT_DISCONNECT');
    ws.close();
  });
});

async function postVoice(srv: Awaited<ReturnType<typeof boot>>, params: Record<string, string>, signed = true) {
  const signature = computeTwilioSignature(srv.runtime.env.TWILIO_AUTH_TOKEN ?? '', `${srv.runtime.env.PUBLIC_BASE_URL}/twilio/voice`, params);
  return fetch(`${srv.httpBase}/twilio/voice`, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...(signed ? { 'X-Twilio-Signature': signature } : {}) },
    body: new URLSearchParams(params),
  });
}

async function openRelay(srv: Awaited<ReturnType<typeof boot>>, callId: string): Promise<WebSocket> {
  const relayUrl = `${(srv.runtime.env.PUBLIC_BASE_URL ?? '').replace(/^https:/, 'wss:')}/twilio/relay`;
  const signature = computeTwilioSignature(srv.runtime.env.TWILIO_AUTH_TOKEN ?? '', relayUrl);
  const socket = new WebSocket(`${srv.wsBase}/twilio/relay`, { headers: { 'X-Twilio-Signature': signature } });
  await new Promise<void>((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject); });
  socket.send(JSON.stringify({ type: 'setup', callSid: callId }));
  return socket;
}

function observe(socket: WebSocket): Frame[] {
  const frames: Frame[] = [];
  socket.on('message', raw => frames.push(frameSchema.parse(JSON.parse(raw.toString())))) ;
  return frames;
}

async function rejectedUpgrade(url: string, headers: Record<string, string> = {}): Promise<number | undefined> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url, { headers });
    socket.on('error', () => {});
    socket.once('open', () => { socket.close(); reject(new Error('Expected upgrade rejection')); });
    socket.once('unexpected-response', (_request, response) => { response.resume(); resolve(response.statusCode); });
  });
}

describe('Twilio signature and request boundaries', () => {
  it('signs sorted POST keys and preserves the complete external URL', () => {
    const url = 'https://example.test/twilio/voice?region=vn';
    const expected = createHmac('sha1', 'secret').update(`${url}AfirstZlast`).digest('base64');
    expect(computeTwilioSignature('secret', url, { Z: 'last', A: 'first' })).toBe(expected);
    expect(validateTwilioSignature({ env: { TWILIO_AUTH_TOKEN: 'secret' }, url, params: { Z: 'last', A: 'first' }, signature: expected })).toBe(true);
    expect(validateTwilioSignature({ env: { TWILIO_AUTH_TOKEN: 'secret' }, url, params: { Z: 'tampered', A: 'first' }, signature: expected })).toBe(false);
    expect(validateTwilioSignature({ env: {}, url, signature: expected })).toBe(false);
    expect(validateTwilioSignature({ env: { NODE_ENV: 'production', TWILIO_SKIP_SIGNATURE: '1' }, url })).toBe(false);
    expect(validateTwilioSignature({ env: { NODE_ENV: 'test', TWILIO_SKIP_SIGNATURE: '1' }, url })).toBe(true);
  });

  it('escapes XML attribute metacharacters', () => {
    expect(xmlEscape(`a&b<"c">'d`)).toBe('a&amp;b&lt;&quot;c&quot;&gt;&apos;d');
  });

  it('rejects invalid webhook and websocket signatures', async () => {
    const srv = await boot();
    const response = await fetch(`${srv.httpBase}/twilio/voice`, {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Twilio-Signature': 'bad' },
      body: new URLSearchParams({ CallSid: 'CA-invalid', From: '+14152345678' }),
    });
    expect(response.status).toBe(403);
    expect(srv.runtime.bindings.size).toBe(0);
    expect(await rejectedUpgrade(`${srv.wsBase}/twilio/relay`)).toBe(403);
  });

  it('permits an explicit non-production signature bypass', async () => {
    const srv = await boot({ env: testEnv({ TWILIO_SKIP_SIGNATURE: '1' }) });
    expect((await postVoice(srv, { CallSid: 'CA-local', From: '+14152345678' }, false)).status).toBe(200);
  });

  it.each(['outbound-api', 'outbound-dial', ''])('identifies the human outbound callee with direction %s', async direction => {
    const srv = await boot({ env: testEnv({ ENABLE_SMS_EPILOGUE: '0' }) });
    const to = '+84912345678', hash = hashPhone(to, 'test-salt-1994');
    srv.memory.recordCallStart(hash); srv.memory.recordEnding(hash, 'TRUE_RESCUE', 80);
    const response = await postVoice(srv, { CallSid: `CA-${direction}`, From: '+14155550100', To: to, Direction: direction });
    expect(response.status).toBe(200);
    expect(srv.runtime.bindings.get(`CA-${direction}`)?.callerHash).toBe(hash);
    const xml = await response.text();
    expect(xml).not.toContain(to);
    expect(xml).toMatch(/welcomeGreeting="[^"]+"/);
    const relay = await openRelay(srv, `CA-${direction}`);
    await vi.waitFor(() => expect(srv.runtime.activeCalls.get(`CA-${direction}`)?.state).toMatchObject({ returningCaller: true, priorCallCount: 1, priorEndings: ['TRUE_RESCUE'] }));
    relay.close();
  });

  it('enforces the pending-call capacity in voice webhooks', async () => {
    const srv = await boot({ env: testEnv({ MAX_ACTIVE_CALLS: '1' }) });
    expect((await postVoice(srv, { CallSid: 'CA-first', From: '+14152345678' })).status).toBe(200);
    const busy = await postVoice(srv, { CallSid: 'CA-busy', From: '+14152345679' });
    expect(await busy.text()).toContain('<Hangup/>');
    expect(srv.runtime.bindings.has('CA-busy')).toBe(false);
  });
});

describe('outbound call authorization, quotas and REST', () => {
  function outbound(srv: Awaited<ReturnType<typeof boot>>, body: unknown, headers: Record<string, string> = {}) {
    return fetch(`${srv.httpBase}/api/outbound-call`, { method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Line9-Token': 'judge-token-1994', ...headers }, body: JSON.stringify(body) });
  }

  it.each([
    { ENABLE_OUTBOUND_CALLS: '0' }, { TWILIO_ACCOUNT_SID: '' }, { TWILIO_AUTH_TOKEN: '' },
    { TWILIO_PHONE_NUMBER: '' }, { PUBLIC_BASE_URL: 'http://example.test' },
    { OUTBOUND_ACCESS_TOKEN: '' }, { PUBLIC_BASE_URL: 'bad-url' },
  ])('fails closed in production with missing outbound requirements %j', overrides => {
    expect(outboundEnabled(testEnv({ NODE_ENV: 'production', ...overrides }))).toBe(false);
  });

  it('rejects cross-origin requests, invalid body fields, large JSON, and the wrong token', async () => {
    const srv = await boot();
    expect((await outbound(srv, { to: '+14152345678' }, { Origin: 'https://evil.example' })).status).toBe(403);
    expect((await outbound(srv, { to: '+14152345678' }, { 'Sec-Fetch-Site': 'cross-site' })).status).toBe(403);
    expect((await outbound(srv, { to: '+14152345678', extra: 'bad' })).status).toBe(400);
    expect((await outbound(srv, { to: '+14152345678', token: 'x'.repeat(5000) })).status).toBe(413);
    expect((await outbound(srv, { to: '+14152345678' }, { 'X-Line9-Token': 'wrong' })).status).toBe(401);
  });

  it('supports a body token and sends correct authenticated REST form fields', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({ sid: 'CA-rest-1' }, { status: 201 }));
    const srv = await boot({ fetch: fetchMock });
    const response = await outbound(srv, { to: '+14152345678', token: 'judge-token-1994' }, { 'X-Line9-Token': 'judge-token-1994', Origin: 'https://line9.example.com' });
    expect(response.status).toBe(200);
    const payload = await response.text();
    expect(payload).not.toContain('14152345678');
    expect(payload).not.toContain('judge-token-1994');
    const [url, options] = fetchMock.mock.calls[0];
    expect(String(url)).toMatch(/Accounts\/ACtest123456\/Calls\.json$/);
    const headers = new Headers(options?.headers);
    expect(headers.get('Authorization')).toBe(`Basic ${Buffer.from('ACtest123456:twilio-secret-token').toString('base64')}`);
    expect(headers.get('Content-Type')).toBe('application/x-www-form-urlencoded');
    const form = new URLSearchParams(String(options?.body));
    expect(form.get('To')).toBe('+14152345678');
    expect(form.get('From')).toBe('+14155550100');
    expect(form.get('Url')).toBe('https://line9.example.com/twilio/voice');
    expect(form.get('TimeLimit')).toBe('300');
    const bodyOnly = await fetch(`${srv.httpBase}/api/outbound-call`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ to: '+84912345678', token: 'judge-token-1994' }) });
    expect(bodyOnly.status).toBe(200);
  });

  it('applies the two-per-hour destination cap through the HTTP endpoint', async () => {
    let calls = 0;
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({ sid: `CA-rate-${++calls}` }));
    const srv = await boot({ fetch: fetchMock });
    expect((await outbound(srv, { to: '+14152345678' })).status).toBe(200);
    expect((await outbound(srv, { to: '+14152345678' })).status).toBe(200);
    expect((await outbound(srv, { to: '+14152345678' })).status).toBe(429);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('expires pending reservations, enforces active capacity, and handles REST errors', async () => {
    let now = 1000, calls = 0;
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({ sid: `CA-slot-${++calls}` }));
    const srv = await boot({ env: testEnv({ MAX_ACTIVE_CALLS: '1' }), fetch: fetchMock, clock: () => now });
    expect((await outbound(srv, { to: '+14152345678' })).status).toBe(200);
    expect((await outbound(srv, { to: '+14152345679' })).status).toBe(503);
    now += 300_001;
    expect((await outbound(srv, { to: '+14152345679' })).status).toBe(200);
    const failed = await boot({ fetch: async () => new Response('unavailable', { status: 503 }) });
    expect((await outbound(failed, { to: '+14152345678' })).status).toBe(502);
    expect(failed.runtime.outboundInFlight).toBe(0);
  });

  it('caps four calls per day to one destination across hourly windows', () => {
    let now = 1000;
    const limiter = new OutboundRateLimiter(() => now);
    expect(limiter.take('destination', 'ip')).toBe(true);
    expect(limiter.take('destination', 'ip')).toBe(true);
    expect(limiter.take('destination', 'ip')).toBe(false);
    now += 3_600_001;
    expect(limiter.take('destination', 'ip')).toBe(true);
    expect(limiter.take('destination', 'ip')).toBe(true);
    now += 3_600_001;
    expect(limiter.take('destination', 'ip')).toBe(false);
    now += 86_400_001;
    expect(limiter.take('destination', 'ip')).toBe(true);
  });

  it('caps four calls per IP/hour and twenty-five calls globally/day', () => {
    let now = 1000;
    const limiter = new OutboundRateLimiter(() => now);
    for (let i = 0; i < 4; i++) expect(limiter.take(`destination-${i}`, 'same-ip')).toBe(true);
    expect(limiter.take('destination-next', 'same-ip')).toBe(false);
    for (let i = 4; i < 25; i++) expect(limiter.take(`destination-${i}`, `ip-${i}`)).toBe(true);
    expect(limiter.take('destination-26', 'ip-26')).toBe(false);
    now += 86_400_001;
    expect(limiter.take('destination-26', 'ip-26')).toBe(true);
  });

  it.each(['+12425551234', '+12465551234', '+13405551234', '+16715551234', '+18095551234', '+14159001234', '+14159761234', '+12115551234', '+14152111234', '+14155550123', '+841800123456', '+841900123456', '+442079460123', '14152345678', '+1400123'])('blocks unsafe destination %s', destination => {
    expect(isAllowedDestination(destination)).toBe(false);
  });

  it.each(['+14152345678', '+16472345678', '+84912345678', '+842412345678'])('allows supported destination %s', destination => {
    expect(isAllowedDestination(destination)).toBe(true);
  });
});

describe('relay events, simulator and SMS lifecycle', () => {
  it('streams fallback speech, processes partial prompts only when final, and handles interruption', async () => {
    const srv = await boot({ env: testEnv({ ENABLE_SMS_EPILOGUE: '0' }) });
    await postVoice(srv, { CallSid: 'CA-prompt', From: '+14152345678', To: '+14155550100' });
    const socket = await openRelay(srv, 'CA-prompt'), frames = observe(socket);
    socket.send(JSON.stringify({ type: 'prompt', voicePrompt: 'Please ', last: false }));
    socket.send(JSON.stringify({ type: 'dtmf', digit: '0' }));
    await vi.waitFor(() => expect(frames.some(frame => frame.type === 'text')).toBe(true));
    expect(srv.runtime.activeCalls.get('CA-prompt')?.state.trust).toBe(40);
    frames.length = 0;
    socket.send(JSON.stringify({ type: 'prompt', voicePrompt: 'stay calm and breathe.', last: true }));
    await vi.waitFor(() => expect(frames.some(frame => frame.type === 'text' && frame.last)).toBe(true));
    expect(frames.some(frame => frame.type === 'text' && frame.last === false && frame.token)).toBe(true);
    expect(srv.runtime.activeCalls.get('CA-prompt')?.state.trust).toBeGreaterThan(40);
    socket.send(JSON.stringify({ type: 'interrupt', utteranceUntilInterrupt: 'I can hear', durationUntilInterruptMs: 100 }));
    await vi.waitFor(() => expect(srv.runtime.activeCalls.get('CA-prompt')?.state.epoch).toBe(1));
    // Real PSTN calls skip static-burst play over live caller speech while raising panic & advancing epoch
    expect(frames.some(frame => frame.type === 'play' && frame.source?.endsWith('/sfx/static-burst.wav'))).toBe(false);
    expect(srv.runtime.activeCalls.get('CA-prompt')?.state.panic).toBeGreaterThan(22);
    socket.close();
  });

  it('skips SMS epilogue on SILENT_DISCONNECT / short hangup and isolates simulator from PSTN capacity & Gemini quota', async () => {
    const twilioFetch = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ sid: 'SM-unused' }, { status: 201 }));
    const geminiGenerate = vi.fn();
    const srv = await boot({
      env: testEnv({ MAX_ACTIVE_CALLS: '1', ENABLE_SMS_EPILOGUE: '1', ENABLE_SIMULATOR: '1' }),
      fetch: twilioFetch,
      npcClient: { generate: geminiGenerate },
    });

    // Open a simulator session and start a call: must NOT starve PSTN capacity or call Gemini
    const sim = new WebSocket(`${srv.wsBase}/ws/watch?simulate=1`);
    await waitForJson(sim, frame => frame.type === 'sim_ready');
    sim.send(JSON.stringify({ type: 'sim.start' }));
    await waitForJson(sim, frame => frame.type === 'call_started');
    sim.send(JSON.stringify({ type: 'sim.say', text: 'Stay calm Mara, I am here.' }));
    await waitForJson(sim, frame => frame.type === 'transcript' && frame.role === 'npc' && Boolean(frame.text) && !frame.text!.includes('dial tone'));
    expect(geminiGenerate).not.toHaveBeenCalled();

    // Real PSTN call STILL succeeds even with MAX_ACTIVE_CALLS=1 and an active simulator!
    const voice = await postVoice(srv, { CallSid: 'CA-real-1', From: '+14152345678', To: '+14155550100' });
    expect(voice.status).toBe(200);
    expect(await voice.text()).toContain('<ConversationRelay');
    const relay = await openRelay(srv, 'CA-real-1');
    // Immediate key 9 (SILENT_DISCONNECT) must NOT send an SMS epilogue
    relay.send(JSON.stringify({ type: 'dtmf', digit: '9' }));
    await waitForJson(relay, frame => frame.type === 'end');
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(twilioFetch).not.toHaveBeenCalled();
    relay.close();
    sim.close();
  });

  it('ends a real session at its maximum call duration and counts its ending once', async () => {
    const srv = await boot({ env: testEnv({ MAX_CALL_MS: '80', ENABLE_SMS_EPILOGUE: '0' }) });
    await postVoice(srv, { CallSid: 'CA-timed', From: '+14152345678' });
    const socket = await openRelay(srv, 'CA-timed');
    const ended = await waitForJson(socket, frame => frame.type === 'end');
    expect(JSON.parse(ended.handoffData ?? '{}').ending).toBe('SILENT_DISCONNECT');
    expect(srv.memory.stats()).toMatchObject({ totalCalls: 1, endings: { SILENT_DISCONNECT: 1 } });
    expect(srv.runtime.activeCalls.size).toBe(0);
    const replay = await postVoice(srv, { CallSid: 'CA-timed', From: '+14152345678' });
    expect(await replay.text()).toBe('<Response><Hangup/></Response>');
    socket.close();
    expect(srv.memory.stats().endings.SILENT_DISCONNECT).toBe(1);
  });

  it('rejects unknown setup calls and invalid simulator payloads', async () => {
    const srv = await boot();
    const relay = await openRelay(srv, 'CA-not-registered');
    expect(await new Promise<number>(resolve => relay.once('close', resolve))).toBe(1008);
    const sim = new WebSocket(`${srv.wsBase}/ws/watch?simulate=1`);
    await waitForJson(sim, frame => frame.type === 'sim_ready');
    sim.send(JSON.stringify({ type: 'sim.dtmf', digit: '11' }));
    expect(await new Promise<number>(resolve => sim.once('close', resolve))).toBe(1008);
  });

  it('disables the simulator by default in production and enforces watch origins', async () => {
    const srv = await boot({ env: testEnv({ NODE_ENV: 'production', ENABLE_SIMULATOR: '0' }) });
    // Missing Origin in production -> 403; bad Origin -> 403; simulator disabled -> 403; bad code -> 400
    expect(await rejectedUpgrade(`${srv.wsBase}/ws/watch`)).toBe(403);
    expect(await rejectedUpgrade(`${srv.wsBase}/ws/watch?simulate=1`, { Origin: 'https://line9.example.com' })).toBe(403);
    expect(await rejectedUpgrade(`${srv.wsBase}/ws/watch?code=ABCD1234`, { Origin: 'https://evil.example' })).toBe(403);
    expect(await rejectedUpgrade(`${srv.wsBase}/ws/watch?code=!bad`, { Origin: 'https://line9.example.com' })).toBe(400);
    const response = await (await fetch(`${srv.httpBase}/api/config`)).json();
    expect(response.simulatorEnabled).toBe(false);
  });

  it('isolates watcher pairing codes, sequences events, and excludes raw hashes and numbers', async () => {
    const srv = await boot();
    const first = new WebSocket(`${srv.wsBase}/ws/watch?code=1234`), second = new WebSocket(`${srv.wsBase}/ws/watch?code=5678`);
    const firstFrames = observe(first), secondFrames = observe(second);
    await Promise.all([new Promise<void>(resolve => first.once('open', resolve)), new Promise<void>(resolve => second.once('open', resolve))]);
    srv.hub.register('watched', '1234'); srv.hub.register('other', '5678');
    srv.hub.emit({ type: 'transcript', callId: 'watched', role: 'npc', speaker: 'operator', line: 1, text: 'Signal check', final: true, epoch: 0 });
    srv.hub.emit({ type: 'call_ended', callId: 'other', reason: 'Signal test', durationMs: 0 });
    await vi.waitFor(() => { expect(firstFrames).toHaveLength(1); expect(secondFrames).toHaveLength(1); });
    expect(firstFrames[0].callId).toBe('watched');
    expect(secondFrames[0].callId).toBe('other');
    expect(secondFrames[0].seq).toBeGreaterThan(firstFrames[0].seq ?? 0);
    first.close(); second.close();
  });

  it('demonstrates sim.say, sim.bargein, sim.hangup and returning memory via simulator events', async () => {
    const srv = await boot();
    const socket = new WebSocket(`${srv.wsBase}/ws/watch?simulate=1`), frames = observe(socket);
    await waitForJson(socket, frame => frame.type === 'sim_ready');
    socket.send(JSON.stringify({ type: 'sim.start' }));
    const started = await waitForJson(socket, frame => frame.type === 'call_started');
    socket.send(JSON.stringify({ type: 'sim.say', text: 'Please breathe, I will help.' }));
    await vi.waitFor(() => expect(frames.some(frame => frame.type === 'transcript' && frame.role === 'npc' && frame.callId === started.callId)).toBe(true));
    socket.send(JSON.stringify({ type: 'sim.bargein' }));
    const interruption = await waitForJson(socket, frame => frame.type === 'interrupted');
    expect(interruption.epoch).toBe(1);
    socket.send(JSON.stringify({ type: 'sim.dtmf', digit: '*' }));
    await waitForJson(socket, frame => frame.type === 'dtmf');
    socket.send(JSON.stringify({ type: 'sim.hangup' }));
    expect((await waitForJson(socket, frame => frame.type === 'ending_unlocked')).ending).toBe('SILENT_DISCONNECT');
    socket.send(JSON.stringify({ type: 'sim.redial' }));
    const returning = await waitForJson(socket, frame => frame.type === 'call_started' && frame.callId !== started.callId);
    expect(returning).toMatchObject({ returningCaller: true, priorCallCount: 1, priorEndings: ['SILENT_DISCONNECT'] });
    expect(JSON.stringify(frames)).not.toContain('callerHash');
    await vi.waitFor(() => expect(frames.some(frame => frame.type === 'transcript' && frame.role === 'npc' && frame.callId === returning.callId && frame.text)).toBe(true));
    expect(await (await fetch(`${srv.httpBase}/api/stats`)).json()).toMatchObject({ totalCalls: 2, uniqueCallers: 1, endings: { SILENT_DISCONNECT: 1 } });
    socket.close();
  });

  it('skips disabled or blocked SMS destinations without making a REST request', async () => {
    const fetchMock = vi.fn<typeof fetch>();
    const srv = await boot({ env: testEnv({ ENABLE_SMS_EPILOGUE: '0' }), fetch: fetchMock });
    const emit = vi.spyOn(srv.hub, 'emit');
    expect(await sendSmsEpilogue(srv.runtime, 'call-disabled', '+14152345678', 'TRUE_RESCUE')).toBe('skipped');
    expect(emit).toHaveBeenCalledWith(expect.objectContaining({ type: 'sms_epilogue', status: 'skipped', toMasked: '+1••••5678' }));
    srv.runtime.env.ENABLE_SMS_EPILOGUE = '1';
    expect(await sendSmsEpilogue(srv.runtime, 'call-blocked', '+841900123456', 'TRUE_RESCUE')).toBe('skipped');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('reports successful and failed SMS delivery without exposing raw numbers', async () => {
    let succeeds = true;
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () => succeeds ? Response.json({ sid: 'SM-success' }, { status: 201 }) : new Response('', { status: 500 }));
    const srv = await boot({ fetch: fetchMock }), emit = vi.spyOn(srv.hub, 'emit');
    expect(await sendSmsEpilogue(srv.runtime, 'call-sms', '+84912345678', 'SECRET_EXTENSION')).toBe('sent');
    expect(emit).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'sms_epilogue', status: 'sent', messageSid: 'SM-success', toMasked: '+84••••5678' }));
    succeeds = false;
    expect(await sendSmsEpilogue(srv.runtime, 'call-sms-fail', '+84912345678', 'SECRET_EXTENSION')).toBe('failed');
    expect(emit).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'sms_epilogue', status: 'failed' }));
    expect(JSON.stringify(emit.mock.calls)).not.toContain('+84912345678');
  });
});
