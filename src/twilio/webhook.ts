import type { RequestHandler } from 'express';
import { z } from 'zod';
import { hashPhone } from '../game/callerMemory.js';
import { buildReturningGreeting, OPENING_GREETING_FIRST_CALL } from '../game/script.js';
import { newPairingCode } from './outbound.js';
import { activeCapacity, type Runtime } from './routes.js';
import { buildRelayWebSocketUrl, twilioRequestUrl, validateTwilioSignature } from './signature.js';

export function xmlEscape(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

export function voiceWebhook(runtime: Runtime): RequestHandler {
  return (request, response) => {
    const body = z.record(z.string(), z.string()).safeParse(request.body);
    if (!body.success) { response.status(400).send('Invalid voice request'); return; }
    if (!validateTwilioSignature({ env: runtime.env, url: twilioRequestUrl(request, runtime.env), signature: request.get('X-Twilio-Signature'), params: body.data })) {
      response.status(403).send('Signature rejected'); return;
    }
    const { CallSid: callId, From: from = '', To: to = '', Direction: direction = '' } = body.data;
    if (!callId) { response.status(400).send('CallSid required'); return; }
    if (runtime.completedCalls.has(callId)) { response.type('text/xml').send('<Response><Hangup/></Response>'); return; }
    if (!runtime.bindings.has(callId) && activeCapacity(runtime) >= runtime.maxActiveCalls) {
      response.type('text/xml').send('<Response><Say>All circuits are busy. Please call again.</Say><Hangup/></Response>'); return;
    }
    const outbound = direction.startsWith('outbound') || (Boolean(runtime.env.TWILIO_PHONE_NUMBER) && from === runtime.env.TWILIO_PHONE_NUMBER);
    const human = outbound ? to : from;
    const callerHash = hashPhone(human || callId, runtime.env.CALLER_HASH_SALT ?? runtime.env.MEMORY_SALT ?? '');
    const existing = runtime.bindings.get(callId);
    const binding = existing ?? { callerHash, pairingCode: newPairingCode([...runtime.bindings.values()].map(item => item.pairingCode).concat(runtime.hub.pairingCodes())), to: human, from: outbound ? from : to, expiresAt: runtime.clock() + 300_000 };
    runtime.bindings.set(callId, binding);
    const history = runtime.memory.get(binding.callerHash);
    const greeting = history ? buildReturningGreeting(history) : OPENING_GREETING_FIRST_CALL;
    let relayUrl: string;
    try { relayUrl = buildRelayWebSocketUrl(runtime.env, request, '/twilio/relay'); }
    catch { response.status(503).send('Public URL unavailable'); return; }
    if (!outbound && runtime.env.NODE_ENV !== 'test') {
      process.stdout.write(`[line9] Inbound call paired: /watch?code=${binding.pairingCode} (callSid=${callId})\n`);
    }
    response.type('text/xml').send(`<Response><Connect><ConversationRelay url="${xmlEscape(relayUrl)}" dtmfDetection="true" interruptible="true" welcomeGreeting="${xmlEscape(greeting)}" language="en-US"><Parameter name="callerHash" value="${binding.callerHash}"/><Parameter name="pairingCode" value="${binding.pairingCode}"/></ConversationRelay></Connect></Response>`);
  };
}
