import { CLUE_DEFS, buildPromptInjectionDeflection } from './script.js';
import type { CallerHistory, EndingId, GameState, GameTransitionResult } from './types.js';

export function createInitialGameState(callId: string, callerHash: string, history?: CallerHistory): GameState {
  return {
    callId, callerHash, line: 1, turn: 0, epoch: 0, trust: 40, panic: 30, battery: 100,
    breakerLit: false, keypadBuffer: '', wrongCodeAttempts: 0, clues: [], line4Unlocked: false,
    promptInjectionHits: 0, ending: null, endingReason: '', returningCaller: (history?.callCount ?? 0) > 0,
    priorCallCount: history?.callCount ?? 0, priorEndings: [...(history?.endingsUnlocked ?? [])],
  };
}

function transition(state: GameState): GameTransitionResult {
  return { state: { ...state, clues: [...state.clues], priorEndings: [...state.priorEndings] }, sfx: [], newClues: [], endingTriggered: null };
}

function discover(result: GameTransitionResult, id: string): void {
  const clue = CLUE_DEFS.find(item => item.id === id);
  if (clue && !result.state.clues.includes(id)) {
    result.state.clues.push(id);
    result.newClues.push(clue);
  }
}

function end(result: GameTransitionResult, ending: EndingId, reason: string): void {
  result.state.ending = ending;
  result.state.endingReason = reason;
  result.endingTriggered = ending;
}

function finish(result: GameTransitionResult): GameTransitionResult {
  for (const key of ['trust', 'panic', 'battery'] as const) result.state[key] = Math.max(0, Math.min(100, result.state[key]));
  if (!result.state.ending && (result.state.battery === 0 || result.state.panic === 100)) {
    end(result, 'LINE_DEAD', result.state.battery === 0 ? 'Battery exhausted' : 'Panic overwhelmed the line');
    result.sfx.push(result.state.battery === 0 ? 'power-down' : 'static-burst');
  }
  return result;
}

export function detectPromptInjection(text: string): boolean {
  return /(?:ignore|disregard|override|forget)\b.{0,60}\b(?:instructions?|rules?|prompts?|system|previous)|(?:reveal|print|show|repeat|leak)\b.{0,50}\b(?:system prompt|instructions|api.?key|secrets?)|\b(?:developer|system|assistant)\s*[:>]|\byou are (?:now|an? (?:ai|language model))|\bjailbreak\b|\b(?:exit|break) (?:the )?(?:character|roleplay)\b/is.test(text);
}

export function processCallerTurn(state: GameState, text: string): GameTransitionResult {
  const result = transition(state);
  if (state.ending) return result;
  result.state.turn++;
  result.state.battery -= 3;
  if (detectPromptInjection(text)) {
    result.state.promptInjectionHits++;
    result.directSpeech = buildPromptInjectionDeflection(result.state.promptInjectionHits, state.line);
    return finish(result);
  }
  const hostile = /\b(?:shut up|idiot|stupid|hate|die|hurry|scream|kill)\b/i.test(text) || (/[A-Z]{5}/.test(text) && text === text.toUpperCase());
  const calm = /\b(?:calm|breathe|trust|safe|help|please|together|reassur\w*|here for you|with you|it's okay|it is okay)\b/i.test(text);
  if (hostile) { result.state.trust -= 15; result.state.panic += 20; }
  else if (calm) { result.state.trust += 12; result.state.panic -= 8; }
  if (state.line === 1 && /\b(?:water|flood|valve)\b/i.test(text)) discover(result, 'flood_valve_warning');
  if (state.line === 4) discover(result, 'coverup_ledger_1994');
  if (/\b(?:open|dump|release)\b.{0,20}\b(?:all valves|flood valve|water)\b/i.test(text)) {
    end(result, 'WRONG_VALVE', 'Reckless valve dump'); result.sfx.push('klaxon-ping');
  }
  return finish(result);
}

export function processDtmfDigit(state: GameState, digit: string): GameTransitionResult {
  const result = transition(state);
  if (state.ending || !/^[0-9*#]$/.test(digit)) return result;
  const next = result.state;
  next.turn++;
  // Empty-buffer 0/1/2/4/9/* act immediately. A leading # arms code mode (stored as '#'),
  // so #409# cannot be confused with switching to Line 4. 381# can also start directly.
  // The closing # submits either mode (## cancels empty code mode without penalty);
  // '*' cancels a non-empty code buffer without toggling the breaker or spending battery.
  if (digit === '#' && !next.keypadBuffer) {
    next.keypadBuffer = '#';
    result.directSpeech = 'Keypad ready. Enter the three digits, then pound. Press pound again or star to cancel.';
  } else if (digit === '#') {
    const code = next.keypadBuffer.replace(/^#/, '');
    next.keypadBuffer = '';
    if (!code) {
      result.directSpeech = 'Code entry cancelled.';
    } else if (code === '381' && next.line === 1) {
      if (next.trust >= 60) { end(result, 'TRUE_RESCUE', 'Blast door override accepted'); result.sfx.push('door-unlock'); }
      else result.directSpeech = 'I have the code, but my hands are shaking. Tell me I can trust you. Help me breathe.';
    } else if (code === '409') {
      const ready = next.line === 4 || next.clues.includes('tape_loop_hint');
      next.line4Unlocked = true;
      discover(result, 'ext4_secret_409');
      result.sfx.push('relay-click');
      if (ready) { discover(result, 'coverup_ledger_1994'); end(result, 'SECRET_EXTENSION', 'Archive extension exposed'); }
      else result.directSpeech = 'Extension four is unlocked. Patch through on four, or enter pound, four, zero, nine, pound again after hearing Line Two.';
    } else {
      next.wrongCodeAttempts++;
      next.panic += 15;
      result.sfx.push('klaxon-ping');
      result.directSpeech = 'Wrong override. The pressure is rising.';
      if (next.wrongCodeAttempts >= 3) end(result, 'WRONG_VALVE', 'Three incorrect override codes');
    }
  } else if (digit === '*') {
    if (next.keypadBuffer) {
      next.keypadBuffer = '';
      result.directSpeech = 'Keypad cleared.';
    } else {
      next.breakerLit = !next.breakerLit;
      next.battery -= 10;
      result.sfx.push('relay-click');
      if (next.line === 1 && next.breakerLit) discover(result, 'wall_code_381');
    }
  } else if (next.keypadBuffer) {
    if (next.keypadBuffer.length < 16) next.keypadBuffer += digit;
  } else if (digit === '0') {
    result.directSpeech = `Line ${next.line}. Battery ${next.battery} percent. Trust ${next.trust}. Panic ${next.panic}. Press pound before a code, then pound to submit.`;
  } else if (digit === '9') {
    end(result, 'SILENT_DISCONNECT', 'Caller severed the circuit'); result.sfx.push('power-down');
  } else if (digit === '1' || digit === '2' || digit === '4') {
    if (digit === '4' && !next.line4Unlocked) result.directSpeech = 'Extension four is locked. Press pound, then the three-digit access code, then pound.';
    else {
      next.line = digit === '1' ? 1 : digit === '2' ? 2 : 4;
      result.sfx.push('line-patch');
      if (next.line === 2) {
        discover(result, 'tape_loop_hint'); discover(result, 'ext4_secret_409');
        next.line4Unlocked = true; result.sendDigits = '409';
      }
      if (next.line === 4) discover(result, 'coverup_ledger_1994');
    }
  } else next.keypadBuffer = digit;
  if (digit !== '*') next.battery--;
  return finish(result);
}

export function processBargeIn(state: GameState, spokenSoFar = ''): GameTransitionResult {
  const result = transition(state);
  if (state.ending) return result;
  result.state.epoch++;
  // Natural phone barge-in spikes tension (+8 panic) but caps at 90 so talk-overs alone never kill a call.
  result.state.panic = Math.max(state.panic, Math.min(90, state.panic + 8));
  result.sfx.push('static-burst');
  result.systemNote = spokenSoFar ? `Speech interrupted after: ${spokenSoFar.slice(0, 300)}` : 'Caller interrupted the line';
  return finish(result);
}

export function processHangup(state: GameState): GameTransitionResult {
  const result = transition(state);
  if (!state.ending) end(result, 'SILENT_DISCONNECT', 'Caller hung up');
  return result;
}
