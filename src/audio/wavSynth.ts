/**
 * Zero-dependency programmatic 16-bit PCM WAV synthesizer (8 kHz mono, PSTN-native).
 * Generates authentic diegetic 1994 telephone switchboard sound effects served at `/sfx/:name.wav`
 * for Twilio ConversationRelay `{ type: "play", source: "https://.../sfx/<name>.wav" }` frames.
 */

export const SFX_NAMES = [
  'relay-click',
  'static-burst',
  'klaxon-ping',
  'door-unlock',
  'line-patch',
  'power-down',
] as const;

export type SfxName = (typeof SFX_NAMES)[number];

const SAMPLE_RATE = 8000;
const cache = new Map<SfxName, Buffer>();

function clamp16(v: number): number {
  const s = Math.max(-1, Math.min(1, v));
  return Math.round(s * 32767);
}

/** Deterministic PRNG (Mulberry32) so synthesized static bursts are reproducible across runs/tests. */
function makeRng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function encodeWav(samples: Float32Array): Buffer {
  const dataBytes = samples.length * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16); // PCM header size
  buf.writeUInt16LE(1, 20); // PCM format
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(SAMPLE_RATE, 24);
  buf.writeUInt32LE(SAMPLE_RATE * 2, 28); // byte rate
  buf.writeUInt16LE(2, 32); // block align
  buf.writeUInt16LE(16, 34); // bits per sample
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < samples.length; i++) {
    buf.writeInt16LE(clamp16(samples[i]), 44 + i * 2);
  }
  return buf;
}

function renderSamples(name: SfxName): Float32Array {
  const rng = makeRng(name.split('').reduce((acc, c) => acc * 31 + c.charCodeAt(0), 1994));
  switch (name) {
    case 'relay-click': {
      // Crisp mechanical switchboard relay snap + short 60 Hz hum tail (0.35s)
      const len = Math.floor(SAMPLE_RATE * 0.35);
      const out = new Float32Array(len);
      for (let i = 0; i < len; i++) {
        const t = i / SAMPLE_RATE;
        const click1 = t < 0.03 ? Math.exp(-t * 140) * (Math.sin(2 * Math.PI * 1250 * t) * 0.6 + (rng() * 2 - 1) * 0.4) : 0;
        const click2 = t > 0.09 && t < 0.13 ? Math.exp(-(t - 0.09) * 160) * Math.sin(2 * Math.PI * 920 * t) * 0.55 : 0;
        const hum = 0.04 * Math.sin(2 * Math.PI * 120 * t) * Math.exp(-t * 5);
        out[i] = click1 + click2 + hum;
      }
      return out;
    }
    case 'static-burst': {
      // Telephone interference crackle on barge-in / noise spike (0.55s)
      const len = Math.floor(SAMPLE_RATE * 0.55);
      const out = new Float32Array(len);
      let lp = 0;
      for (let i = 0; i < len; i++) {
        const t = i / SAMPLE_RATE;
        const env = Math.sin(Math.PI * (i / len)) * (0.55 + 0.45 * Math.sin(2 * Math.PI * 23 * t));
        const white = rng() * 2 - 1;
        lp = lp * 0.65 + white * 0.35;
        const buzz = 0.18 * Math.sin(2 * Math.PI * 180 * t);
        out[i] = (lp * 0.72 + buzz) * env;
      }
      return out;
    }
    case 'klaxon-ping': {
      // Twin subterranean flood-warning sonar ping (0.85s)
      const len = Math.floor(SAMPLE_RATE * 0.85);
      const out = new Float32Array(len);
      for (let i = 0; i < len; i++) {
        const t = i / SAMPLE_RATE;
        const p1 = t < 0.35 ? Math.exp(-t * 9) * Math.sin(2 * Math.PI * 660 * t) : 0;
        const p2 = t >= 0.38 ? Math.exp(-(t - 0.38) * 8) * Math.sin(2 * Math.PI * 520 * (t - 0.38)) : 0;
        out[i] = (p1 + p2) * 0.52;
      }
      return out;
    }
    case 'door-unlock': {
      // Heavy magnetic blast-door solenoid release + ascending confirmation chime (1.1s)
      const len = Math.floor(SAMPLE_RATE * 1.1);
      const out = new Float32Array(len);
      for (let i = 0; i < len; i++) {
        const t = i / SAMPLE_RATE;
        const thud = t < 0.18 ? Math.exp(-t * 28) * Math.sin(2 * Math.PI * 110 * t) * 0.75 : 0;
        const tone1 = t >= 0.2 && t < 0.5 ? Math.exp(-(t - 0.2) * 7) * Math.sin(2 * Math.PI * 587.33 * t) * 0.45 : 0;
        const tone2 = t >= 0.45 ? Math.exp(-(t - 0.45) * 4.5) * Math.sin(2 * Math.PI * 880 * t) * 0.5 : 0;
        out[i] = thud + tone1 + tone2;
      }
      return out;
    }
    case 'line-patch': {
      // Dual-tone PSTN switchboard patch chime (0.6s)
      const len = Math.floor(SAMPLE_RATE * 0.6);
      const out = new Float32Array(len);
      for (let i = 0; i < len; i++) {
        const t = i / SAMPLE_RATE;
        const dt1 = t < 0.18 ? 0.32 * (Math.sin(2 * Math.PI * 697 * t) + Math.sin(2 * Math.PI * 1209 * t)) : 0;
        const dt2 = t >= 0.24 && t < 0.44 ? 0.32 * (Math.sin(2 * Math.PI * 852 * t) + Math.sin(2 * Math.PI * 1477 * t)) : 0;
        const crackle = (rng() * 2 - 1) * 0.05;
        out[i] = dt1 + dt2 + crackle;
      }
      return out;
    }
    case 'power-down': {
      // Falling turbine pitch + dying relay fade (1.2s)
      const len = Math.floor(SAMPLE_RATE * 1.2);
      const out = new Float32Array(len);
      let phase = 0;
      for (let i = 0; i < len; i++) {
        const u = i / len;
        const freq = 420 * Math.pow(0.18, u);
        phase += (2 * Math.PI * freq) / SAMPLE_RATE;
        const env = (1 - u) * Math.min(1, u * 18);
        out[i] = Math.sin(phase) * 0.55 * env + (rng() * 2 - 1) * 0.06 * env;
      }
      return out;
    }
  }
}

export function isSfxName(value: string): value is SfxName {
  return (SFX_NAMES as readonly string[]).includes(value);
}

export function getSfxWav(name: SfxName): Buffer {
  const existing = cache.get(name);
  if (existing) return existing;
  const wav = encodeWav(renderSamples(name));
  cache.set(name, wav);
  return wav;
}
