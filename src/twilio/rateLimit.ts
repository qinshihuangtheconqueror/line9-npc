import { createHash } from 'node:crypto';

const blockedAreaCodes = new Set(['242', '246', '264', '268', '284', '340', '345', '441', '473', '649', '658', '664', '670', '671', '684', '721', '758', '767', '784', '787', '809', '829', '849', '868', '869', '876', '939', '900', '976']);

export function isAllowedDestination(to: string): boolean {
  if (!/^\+[1-9]\d{7,14}$/.test(to)) return false;
  if (to.startsWith('+1')) {
    if (!/^\+1[2-9]\d{2}[2-9]\d{6}$/.test(to)) return false;
    const area = to.slice(2, 5), exchange = to.slice(5, 8), subscriber = to.slice(8);
    return !blockedAreaCodes.has(area) && !/^[2-9]11$/.test(area) && !/^[2-9]11$/.test(exchange)
      && exchange !== '900' && exchange !== '976' && !(exchange === '555' && /^01\d\d$/.test(subscriber));
  }
  // Vietnamese mobile (3/5/7/8/9) and fixed-line (2) geographic numbers only.
  return /^\+84(?:[35789]\d{8}|2\d{9})$/.test(to);
}

export function maskPhone(phone: string): string {
  return /^\+\d{8,15}$/.test(phone) ? `${phone.startsWith('+84') ? '+84' : '+1'}••••${phone.slice(-4)}` : 'withheld';
}

export class OutboundRateLimiter {
  private readonly hits: { time: number; destination: string; ip: string }[] = [];
  constructor(private readonly clock: () => number = Date.now) {}

  take(destination: string, ip: string): boolean {
    const now = this.clock(), hour = now - 3_600_000, day = now - 86_400_000;
    while (this.hits.length && this.hits[0].time <= day) this.hits.shift();
    const key = createHash('sha256').update(destination).digest('hex');
    const destinationHits = this.hits.filter(hit => hit.destination === key);
    if (this.hits.length >= 25 || destinationHits.length >= 4 || destinationHits.filter(hit => hit.time > hour).length >= 2
      || this.hits.filter(hit => hit.ip === ip && hit.time > hour).length >= 4) return false;
    this.hits.push({ time: now, destination: key, ip });
    return true;
  }
}
