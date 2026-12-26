import { GoogleGenAI } from '@google/genai';
import { buildNpcSystemPrompt, buildScriptedFallbackReply, CLUE_DEFS } from '../game/script.js';
import type { ClueDef, GameState } from '../game/types.js';

export function normalizeSpokenText(text: string): string {
  const clean = text.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1').replace(/https?:\/\/\S+/gi, '')
    .replace(/[`*_#~>|]/g, '').replace(/[\p{Extended_Pictographic}\uFE0F\u200D]/gu, '')
    .replace(/\s+/g, ' ').trim();
  return (clean.match(/[^.!?]+[.!?]*(?:\s|$)/g) ?? [clean]).slice(0, 3).join('').trim().slice(0, 900);
}

export interface NpcClient {
  generate(input: { model: string; system: string; text: string; signal: AbortSignal }): Promise<AsyncIterable<{ text?: string }>>;
}

export class NpcEngine {
  private readonly client: NpcClient | undefined;
  private readonly model: string;
  private readonly timeoutMs: number;

  constructor(options: { env?: NodeJS.ProcessEnv; client?: NpcClient; timeoutMs?: number } = {}) {
    const env = options.env ?? process.env;
    this.model = env.GEMINI_MODEL ?? 'gemini-2.5-flash';
    this.timeoutMs = options.timeoutMs ?? 6000;
    this.client = options.client;
    if (!this.client && env.GEMINI_API_KEY) {
      const ai = new GoogleGenAI({ apiKey: env.GEMINI_API_KEY });
      this.client = { generate: input => ai.models.generateContentStream({
        model: input.model, contents: input.text,
        config: { systemInstruction: input.system, abortSignal: input.signal, temperature: 0.65, maxOutputTokens: 220 },
      }) };
    }
  }

  async *stream(
    state: GameState,
    text: string,
    newClues: ClueDef[] = [],
    signal?: AbortSignal,
    options: { fallbackOnly?: boolean } = {},
  ): AsyncGenerator<string> {
    if (signal?.aborted) return;
    const fallback = () => normalizeSpokenText(buildScriptedFallbackReply(state, text, newClues));
    if (options.fallbackOnly || !this.client) { yield fallback(); return; }
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal?.addEventListener('abort', abort, { once: true });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timed = async <T>(operation: Promise<T>): Promise<T> => {
      let onAbort: (() => void) | undefined;
      try {
        return await Promise.race([operation, new Promise<never>((_resolve, reject) => {
          onAbort = () => reject(new Error('Generation aborted'));
          controller.signal.addEventListener('abort', onAbort, { once: true });
          timer = setTimeout(() => { reject(new Error('Generation timed out')); controller.abort(); }, this.timeoutMs);
          if (controller.signal.aborted) onAbort();
        })]);
      } finally {
        clearTimeout(timer);
        if (onAbort) controller.signal.removeEventListener('abort', onAbort);
      }
    };
    let buffer = '';
    let emitted = 0;
    try {
      const stream = await timed(this.client.generate({
        model: this.model, system: buildNpcSystemPrompt(state, CLUE_DEFS.filter(clue => state.clues.includes(clue.id))), text, signal: controller.signal,
      }));
      const iterator = stream[Symbol.asyncIterator]();
      while (emitted < 3) {
        const chunk = await timed(iterator.next());
        if (signal?.aborted) return;
        if (chunk.done) break;
        buffer += (chunk.value.text ?? '').replace(/[`*_#~>|]/g, '');
        let match = buffer.match(/^([\s\S]*?[.!?])(?:\s|$)/);
        while (match && emitted < 3) {
          const spoken = normalizeSpokenText(match[1]);
          buffer = buffer.slice(match[0].length);
          if (spoken) { emitted++; yield `${spoken} `; }
          match = buffer.match(/^([\s\S]*?[.!?])(?:\s|$)/);
        }
      }
      if (buffer.trim() && emitted < 3) { const spoken = normalizeSpokenText(buffer); if (spoken) { emitted++; yield spoken; } }
      if (!emitted) yield fallback();
    } catch {
      if (!signal?.aborted) yield fallback();
    } finally {
      controller.abort();
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
    }
  }
}
