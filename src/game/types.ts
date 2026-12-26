import type { SfxName } from '../audio/wavSynth.js';

/** Active switchboard extension inside Sub-Station 9 (1994). */
export type SwitchboardLine = 1 | 2 | 4;

/** Five deterministic, mutually exclusive endings unlocked by caller choices & keypad actions. */
export type EndingId =
  | 'TRUE_RESCUE'       // Built trust >= 60, entered 3-8-1-# on Line 1 to unlock Blast Door B
  | 'SECRET_EXTENSION'  // Discovered Line 4 (4-0-9-#) and exposed the 1994 cover-up archive
  | 'WRONG_VALVE'       // Entered wrong override code 3 times OR triggered reckless valve dump
  | 'LINE_DEAD'         // Battery hit 0% or Panic hit 100% (signal collapsed)
  | 'SILENT_DISCONNECT';// Caller hung up early or pressed 9 to sever the line

export interface ClueDef {
  id: string;
  title: string;
  detail: string;
  discoveredOnLine: SwitchboardLine;
}

export interface CallerHistory {
  callerHash: string;
  callCount: number;
  lastSeenAt: string;
  endingsUnlocked: EndingId[];
  bestTrust: number;
  lastEnding: EndingId | null;
}

export interface GameState {
  callId: string;
  callerHash: string;
  line: SwitchboardLine;
  turn: number;
  epoch: number;
  trust: number;            // 0..100 (starts 40; +10..15 calm help, -10..20 panic/hostility)
  panic: number;            // 0..100 (starts 30; spikes on barge-in interruptions & wrong codes)
  battery: number;          // 0..100 (starts 100; drains each turn & on breaker flash)
  breakerLit: boolean;      // toggled via keypad '*' (reveals wall markings, costs 10% battery)
  keypadBuffer: string;     // digits entered before '#'
  wrongCodeAttempts: number;// 3 wrong codes triggers WRONG_VALVE ending
  clues: string[];          // discovered clue IDs
  line4Unlocked: boolean;   // unlocked via keypad 4-0-9-# or discovering Line 2 archive clue
  promptInjectionHits: number;
  ending: EndingId | null;
  endingReason: string;
  returningCaller: boolean;
  priorCallCount: number;
  priorEndings: EndingId[];
}

export interface GameTransitionResult {
  state: GameState;
  sfx: SfxName[];
  sendDigits?: string;
  directSpeech?: string;
  newClues: ClueDef[];
  endingTriggered: EndingId | null;
  systemNote?: string;
}

export interface WatchEventBase {
  callId: string;
  seq: number;
  ts: string;
}

export type WatchEvent = WatchEventBase &
  (
    | {
        type: 'call_started';
        from: string;
        to: string;
        pairingCode: string;
        startedAt: string;
        simulated: boolean;
        returningCaller: boolean;
        priorCallCount: number;
        priorEndings: EndingId[];
        maxCallMs: number;
      }
    | {
        type: 'state_updated';
        state: Omit<GameState, 'callerHash'>;
        cluesDetailed: ClueDef[];
      }
    | {
        type: 'transcript';
        role: 'caller' | 'npc' | 'system';
        speaker: string;
        line: SwitchboardLine;
        text: string;
        final: boolean;
        epoch: number;
        interrupted?: boolean;
      }
    | {
        type: 'sfx_played';
        sfx: SfxName;
        reason: string;
      }
    | {
        type: 'dtmf';
        digit: string;
        buffer: string;
        note: string;
      }
    | {
        type: 'interrupted';
        epoch: number;
        spokenSoFar: string;
        panicDelta: number;
      }
    | {
        type: 'ending_unlocked';
        ending: EndingId;
        title: string;
        summary: string;
        trust: number;
        panic: number;
        battery: number;
        cluesFound: number;
      }
    | {
        type: 'sms_epilogue';
        status: 'sent' | 'skipped' | 'failed';
        messageSid?: string;
        toMasked?: string;
        reason?: string;
      }
    | {
        type: 'latency';
        p50Ms: number;
        lastMs: number;
        turns: number;
      }
    | {
        type: 'call_ended';
        reason: string;
        durationMs: number;
      }
  );

type DistributiveOmit<T, K extends keyof never> = T extends unknown ? Omit<T, K> : never;
export type WatchEventInput = DistributiveOmit<WatchEvent, 'seq' | 'ts'>;
