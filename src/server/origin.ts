import type { IncomingMessage } from 'node:http';

export function isSameOrigin(
  request: IncomingMessage,
  publicBaseUrl?: string,
  options: { requireOrigin?: boolean } = {},
): boolean {
  if (request.headers['sec-fetch-site'] === 'cross-site') return false;
  const origin = request.headers.origin;
  if (!origin) return !options.requireOrigin;
  try {
    const secure = 'encrypted' in request.socket && request.socket.encrypted;
    const expected = publicBaseUrl ? new URL(publicBaseUrl).origin : `${secure ? 'https' : 'http'}://${request.headers.host}`;
    return new URL(origin).origin === expected;
  } catch { return false; }
}
