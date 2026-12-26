import type { EndingId } from '../game/types.js';
import { ENDING_META } from '../game/script.js';
import { isAllowedDestination, maskPhone } from './rateLimit.js';
import { twilioPost } from './outbound.js';
import type { Runtime } from './routes.js';

export function smsEpilogueEnabled(env: NodeJS.ProcessEnv): boolean {
  return env.ENABLE_SMS_EPILOGUE === '1' && Boolean(env.TWILIO_ACCOUNT_SID && env.TWILIO_AUTH_TOKEN && env.TWILIO_PHONE_NUMBER);
}

export async function sendSmsEpilogue(runtime: Pick<Runtime, 'env' | 'fetch' | 'hub' | 'smsLimiter'>, callId: string, to: string, ending: EndingId): Promise<'sent' | 'skipped' | 'failed'> {
  const toMasked = maskPhone(to);
  if (!smsEpilogueEnabled(runtime.env) || !isAllowedDestination(to)) {
    runtime.hub.emit({ type: 'sms_epilogue', callId, status: 'skipped', toMasked, reason: 'Disabled or destination not allowed' });
    return 'skipped';
  }
  if (!runtime.smsLimiter.take(to, `sms:${toMasked}`)) {
    runtime.hub.emit({ type: 'sms_epilogue', callId, status: 'skipped', toMasked, reason: 'SMS rate limit reached' });
    return 'skipped';
  }
  try {
    const meta = ENDING_META[ending];
    const result = await twilioPost(runtime, 'Messages', { To: to, From: runtime.env.TWILIO_PHONE_NUMBER ?? '', Body: `LINE 9 — ${meta.title}\n${meta.smsLine}` });
    runtime.hub.emit({ type: 'sms_epilogue', callId, status: 'sent', toMasked, messageSid: result.sid });
    return 'sent';
  } catch {
    runtime.hub.emit({ type: 'sms_epilogue', callId, status: 'failed', toMasked, reason: 'Message delivery failed' });
    return 'failed';
  }
}
