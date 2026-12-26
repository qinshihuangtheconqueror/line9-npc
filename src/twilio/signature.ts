import { createHmac, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';

export function secureEqual(left: string, right: string): boolean {
  const a = Buffer.from(left), b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function computeTwilioSignature(authToken: string, url: string, params: Record<string, string> = {}): string {
  const value = url + Object.keys(params).sort().map(key => key + params[key]).join('');
  return createHmac('sha1', authToken).update(value).digest('base64');
}

export function validateTwilioSignature(input: {
  env: NodeJS.ProcessEnv; url: string; signature?: string; params?: Record<string, string>;
}): boolean {
  if (input.env.TWILIO_SKIP_SIGNATURE === '1') return input.env.NODE_ENV !== 'production';
  const token = input.env.TWILIO_AUTH_TOKEN;
  if (!token || !input.signature) return false;
  return secureEqual(computeTwilioSignature(token, input.url, input.params), input.signature);
}

export function resolvePublicBaseUrl(env: NodeJS.ProcessEnv, request?: IncomingMessage): string {
  const configured = env.PUBLIC_BASE_URL?.trim();
  if (configured) return configured.replace(/\/$/, '');
  const host = request?.headers.host ?? 'localhost:3200';
  const forwardedProto = request?.headers['x-forwarded-proto'];
  const protoHeader = Array.isArray(forwardedProto) ? forwardedProto[0] : forwardedProto;
  const proto = protoHeader?.split(',')[0]?.trim()
    || (request && 'encrypted' in request.socket && request.socket.encrypted ? 'https' : 'http');
  return `${proto}://${host}`;
}

export function twilioRequestUrl(request: IncomingMessage, env: NodeJS.ProcessEnv): string {
  // PUBLIC_BASE_URL preserves the externally signed URL behind a TLS-terminating proxy.
  const base = resolvePublicBaseUrl(env, request);
  return `${base}${request.url ?? '/'}`;
}

export function buildRelayWebSocketUrl(env: NodeJS.ProcessEnv, request?: IncomingMessage, pathAndQuery = '/twilio/relay'): string {
  const base = new URL(resolvePublicBaseUrl(env, request));
  const wsProto = base.protocol === 'https:' ? 'wss:' : 'ws:';
  const basePath = base.pathname.replace(/\/$/, '');
  const normalizedPath = pathAndQuery.startsWith('/') ? pathAndQuery : `/${pathAndQuery}`;
  return `${wsProto}//${base.host}${basePath}${normalizedPath}`;
}

export function validateTwilioWebSocketSignature(input: {
  env: NodeJS.ProcessEnv; request: IncomingMessage; signature?: string;
}): boolean {
  if (input.env.TWILIO_SKIP_SIGNATURE === '1') return input.env.NODE_ENV !== 'production';
  const token = input.env.TWILIO_AUTH_TOKEN;
  if (!token || !input.signature) return false;
  let primaryUrl: string;
  try { primaryUrl = buildRelayWebSocketUrl(input.env, input.request, input.request.url ?? '/twilio/relay'); }
  catch { return false; }
  if (secureEqual(computeTwilioSignature(token, primaryUrl), input.signature)) return true;
  // Twilio's WebSocket signature can include a trailing slash on the path component.
  const parsed = new URL(primaryUrl);
  if (!parsed.pathname.endsWith('/')) {
    parsed.pathname = `${parsed.pathname}/`;
    if (secureEqual(computeTwilioSignature(token, parsed.toString()), input.signature)) return true;
  }
  return false;
}
