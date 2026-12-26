import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type { CallerHistory, EndingId } from './types.js';

export const ENDING_IDS = ['TRUE_RESCUE', 'SECRET_EXTENSION', 'WRONG_VALVE', 'LINE_DEAD', 'SILENT_DISCONNECT'] as const;
const historySchema = z.object({
  callerHash: z.string().regex(/^[a-f0-9]{64}$/), callCount: z.number().int().nonnegative(),
  lastSeenAt: z.string(), endingsUnlocked: z.array(z.enum(ENDING_IDS)), bestTrust: z.number().min(0).max(100),
  lastEnding: z.enum(ENDING_IDS).nullable(),
});
const storageSchema = z.object({
  callers: z.array(historySchema),
  endings: z.record(z.enum(ENDING_IDS), z.number().int().nonnegative()),
});

export function hashPhone(raw: string, salt = process.env.CALLER_HASH_SALT ?? process.env.MEMORY_SALT ?? ''): string {
  let digits = raw.replace(/\D/g, '');
  if (digits.startsWith('00')) digits = digits.slice(2);
  if (digits.length === 10) digits = `1${digits}`;
  return createHash('sha256').update(`${salt}\0+${digits}`).digest('hex');
}

export function emptyEndingCounts(): Record<EndingId, number> {
  return { TRUE_RESCUE: 0, SECRET_EXTENSION: 0, WRONG_VALVE: 0, LINE_DEAD: 0, SILENT_DISCONNECT: 0 };
}

export class CallerMemory {
  private readonly callers = new Map<string, CallerHistory>();
  private endings = emptyEndingCounts();
  private readonly file: string | undefined;
  private readonly clock: () => number;

  constructor(options: { file?: string; clock?: () => number } = {}) {
    this.file = options.file ?? process.env.MEMORY_FILE;
    this.clock = options.clock ?? Date.now;
    if (this.file && existsSync(this.file)) {
      const saved = storageSchema.parse(JSON.parse(readFileSync(this.file, 'utf8')));
      for (const history of saved.callers) this.callers.set(history.callerHash, history);
      this.endings = saved.endings;
    }
  }

  get(callerHash: string): CallerHistory | undefined {
    const history = this.callers.get(callerHash);
    return history ? structuredClone(history) : undefined;
  }

  recordCallStart(callerHash: string): CallerHistory {
    if (!/^[a-f0-9]{64}$/.test(callerHash)) throw new Error('Caller memory requires a SHA-256 hash');
    const history = this.get(callerHash) ?? {
      callerHash, callCount: 0, lastSeenAt: '', endingsUnlocked: [], bestTrust: 0, lastEnding: null,
    };
    history.callCount++;
    history.lastSeenAt = new Date(this.clock()).toISOString();
    this.callers.set(callerHash, history);
    this.persist();
    return structuredClone(history);
  }

  recordEnding(callerHash: string, ending: EndingId, trust: number): void {
    const history = this.get(callerHash);
    if (!history) throw new Error('Record call start before its ending');
    if (!history.endingsUnlocked.includes(ending)) history.endingsUnlocked.push(ending);
    history.lastEnding = ending;
    history.bestTrust = Math.max(history.bestTrust, Math.min(100, Math.max(0, trust)));
    history.lastSeenAt = new Date(this.clock()).toISOString();
    this.callers.set(callerHash, history);
    this.endings[ending]++;
    this.persist();
  }

  stats(): { totalCalls: number; uniqueCallers: number; endings: Record<EndingId, number> } {
    return {
      totalCalls: [...this.callers.values()].reduce((sum, caller) => sum + caller.callCount, 0),
      uniqueCallers: this.callers.size, endings: { ...this.endings },
    };
  }

  private persist(): void {
    if (!this.file) return;
    mkdirSync(path.dirname(this.file), { recursive: true });
    const temporary = `${this.file}.${randomUUID()}.tmp`;
    writeFileSync(temporary, JSON.stringify({ callers: [...this.callers.values()], endings: this.endings }), { mode: 0o600 });
    renameSync(temporary, this.file);
  }
}
