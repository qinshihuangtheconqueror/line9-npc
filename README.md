# LINE 9: The Last Dispatch

> **It is 1994. A tunnel has collapsed on Sub-Station 9. Your phone is the only line still lit on the switchboard.**

LINE 9 is a **Voice-First NPC** thriller you play by calling a real phone number. Mara, the trapped night operator,
answers. You talk her through the dark, flip breakers and punch override codes on *your own phone's keypad*, patch across
to a looping archive tape, and maybe find the unlisted extension that exposes what really happened down there.

Built for the **Twilio Voice AI Hackathon — Track 2: The Voice-First NPC** with Twilio **ConversationRelay**, Gemini
streaming, and a deterministic game engine that owns every outcome.

- **Real PSTN call**: no app, no browser. Any phone works.
- **The keypad is the controller**: DTMF puzzles are diegetic hardware on the switchboard.
- **Barge-in is a mechanic**: cut Mara off and her panic spikes.
- **She remembers you**: cross-call memory keyed by a SHA-256 hash of your number.
- **She never breaks character**: prompt-injection attempts are heard as line noise.
- **Five endings**, a post-call **SMS epilogue**, and a **CRT oscilloscope** companion screen at `/watch`.

## Architecture

```mermaid
flowchart LR
  Caller((Caller phone)) -->|PSTN| Twilio[Twilio Voice]
  Twilio -->|POST /twilio/voice<br/>signature checked| TwiML[TwiML: Connect / ConversationRelay]
  TwiML -->|wss| Relay[WS /twilio/relay]
  Relay -->|setup / prompt / interrupt / dtmf| Engine[Game engine<br/>trust · panic · battery · keypad]
  Engine --> NPC[npcEngine]
  NPC -->|stream| Gemini[(Gemini)]
  NPC -.->|offline / timeout| Fallback[Scripted fallback]
  Engine -->|text / play / sendDigits / end| Relay
  Relay -->|TTS + audio| Twilio
  Twilio -->|GET /sfx/name.wav| SFX[Procedural WAV SFX]
  Engine --> Memory[(Caller memory<br/>SHA-256 hash)]
  Engine -->|on ending| SMS[SMS epilogue]
  Engine -->|events| Watch[WS /ws/watch]
  Watch --> UI[/watch CRT companion UI/]
```

The engine is the single source of truth: Gemini only writes Mara's *words*. Doors, valves and endings are decided by
deterministic state transitions, so the model can never "talk" the game into a state it has not reached.

## The five endings

| Ending | How you get there |
|---|---|
| `TRUE_RESCUE` | Build trust to 60 or more, then enter `3-8-1-#` (or `#381#`) on Line 1. Blast Door B opens. |
| `SECRET_EXTENSION` | Enter `#409#` to unlock unlisted Line 4; enter `#409#` again on Line 4 (or after hearing Line 2's tape) to expose the 1994 ledger. |
| `WRONG_VALVE` | Enter three wrong `#` codes (or tell Mara to dump the flood valves). The drainage valves flood the chamber. |
| `LINE_DEAD` | Battery reaches 0% or panic reaches 100%. The signal collapses. |
| `SILENT_DISCONNECT` | Hang up early, or press `9` (outside code entry) to sever the line. |

## DTMF hardware map

| Key | Effect |
|---|---|
| `#` ... `#` | Code-entry mode (required for codes starting with `1`/`2`/`4`/`9`/`0`). Press `##` or `*` to cancel without penalty. |
| `3` `8` `1` `#` | Blast Door B override (also accepts `#381#`). Opens Blast Door B (`TRUE_RESCUE`) on Line 1 when trust ≥ 60. |
| `#` `4` `0` `9` `#` | Unlocks secret Line 4 on first entry; triggers `SECRET_EXTENSION` once you have heard Line 2's tape or patched to Line 4. |
| `0` | Status readout: line, battery, trust, panic. |
| `1` / `2` / `4` | Switch lines (`line-patch` SFX). Line 2 plays `409` tape tones back via `sendDigits` and unlocks Line 4. |
| `*` | Clears an active keypad buffer (0% battery cost), or toggles the breaker flash when buffer is empty (reveals `381`, costs 10% battery). |
| `9` | Sever the line → `SILENT_DISCONNECT` (only when not inside `#...#` code entry). |
| wrong code + `#` ×3 | `WRONG_VALVE`. |
| battery ≤ 0 or panic ≥ 100 | `LINE_DEAD`. |

Sound effects are synthesized at startup as 8 kHz PCM WAVs (`relay-click`, `static-burst`, `klaxon-ping`,
`door-unlock`, `line-patch`, `power-down`) and played through ConversationRelay `play` frames.

## HTTP / WebSocket API

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/health` | Liveness probe (used by Docker, Render, Fly). |
| `GET` | `/api/config` | Public feature flags for the companion UI (no secrets). |
| `GET` | `/api/stats` | Aggregate counts: total calls, unique callers, endings unlocked. |
| `GET` | `/api/active-calls` | Operator endpoint returning active PSTN call pairing codes (masked phones only). Requires `Authorization: Bearer $OUTBOUND_ACCESS_TOKEN` or `X-Line9-Token`. |
| `POST` | `/api/outbound-call` | "Mara calls you back". Disabled unless `ENABLE_OUTBOUND_CALLS=1`; accepts `Authorization: Bearer $OUTBOUND_ACCESS_TOKEN` or `X-Line9-Token`; toll-fraud number filter; returns an 8-char `pairingCode` and auto-pairs `/watch`. |
| `GET` | `/sfx/:name.wav` | Procedural switchboard SFX. |
| `POST` | `/twilio/voice` | Twilio voice webhook. Returns ConversationRelay TwiML. |
| `WS` | `/twilio/relay` | ConversationRelay socket (`setup`, `prompt`, `interrupt`, `dtmf`, `error` in; `text`, `play`, `sendDigits`, `end` out). Signed against exact `wss://` URL. |
| `WS` | `/ws/watch` | Companion UI event stream (`?code=<8-char>` pairs to a live PSTN call; `?simulate=1` opens the rate-limited browser simulator when `ENABLE_SIMULATOR=1`). |

## Quickstart

```bash
pnpm install
cp .env.example .env          # fill in Twilio, CALLER_HASH_SALT, and optional Gemini values
pnpm dev:server               # http://localhost:3200
pnpm dev:web                  # optional: Vite dev server for /watch on :5174
ngrok http 3200               # copy the https URL into PUBLIC_BASE_URL and restart
```

In the Twilio console, open your number → **Voice Configuration** → "A call comes in" → **Webhook**
`https://<your-ngrok-host>/twilio/voice` (HTTP POST).

**Watching a live PSTN call on `/watch`:**
- **Fastest (auto-paired):** Open `/watch`, enter your E.164 phone + `OUTBOUND_ACCESS_TOKEN` in **Judge PSTN Call-Me**, and click **Dial Me**. The UI automatically pairs to `/watch?code=<CODE>` as your phone rings.
- **Inbound dial-in:** Call your Twilio number directly, read the 8-char pairing code from server logs (`[line9] Inbound call paired: /watch?code=<CODE>`) or `GET /api/active-calls` (with your `OUTBOUND_ACCESS_TOKEN`), and open `https://<host>/watch?code=<CODE>`.
- **No phone / offline:** Open `http://localhost:3200/watch?simulate=1` (when `ENABLE_SIMULATOR=1`).

No Gemini key? The NPC runs on the deterministic scripted fallback, so the whole game is playable offline.

```bash
pnpm run check                # typecheck + vitest
pnpm run build && pnpm start  # production build
docker build -t line9-npc . && docker run -p 3200:3200 --env-file .env line9-npc
```

Deployment: `render.yaml` (Render Blueprint with persistent `/app/data` disk) and `fly.toml` (Fly.io with `/app/data` volume mount) are included, both always-on with `/health`
checks and fail-closed defaults. Step-by-step owner runbook: [docs/TWILIO_TRACK2_DEVPOST_SUBMISSION.md](docs/TWILIO_TRACK2_DEVPOST_SUBMISSION.md).

## Security notes

- **Twilio signature, fail-closed.** `/twilio/voice` validates `X-Twilio-Signature` against `https://` `PUBLIC_BASE_URL` and `/twilio/relay` validates the WebSocket upgrade against the exact `wss://` relay URL.
  In `NODE_ENV=production`, the server refuses to start if `TWILIO_SKIP_SIGNATURE=1`, if `CALLER_HASH_SALT` is empty, or if `TWILIO_AUTH_TOKEN` is set without an `https://` `PUBLIC_BASE_URL`.
- **Toll-fraud-safe outbound & capped SMS.** Outbound calls and SMS epilogues are off by default, destination numbers are filtered (Caribbean NANP, 900/976, 555-01xx, and non-US/CA/VN prefixes rejected), SMS epilogues are rate-limited and skipped on `SILENT_DISCONNECT` or short (<2 turn) calls, and `POST /api/outbound-call` requires `OUTBOUND_ACCESS_TOKEN`.
- **Isolated simulator.** Simulator sessions default off in production (`ENABLE_SIMULATOR=0`), never consume PSTN `MAX_ACTIVE_CALLS` slots, default to zero Gemini API usage (`SIMULATOR_USE_GEMINI=0`), and enforce same-origin + per-IP connection caps.
- **No raw phone numbers stored.** Caller memory is keyed by salted SHA-256 hash (`CALLER_HASH_SALT`); the UI and logs show masked numbers only.
- **No PII or secrets in logs**, `/api/config`, or the watch stream.
- **Prompt injection.** Attempts to extract instructions are detected and answered in character; the system prompt
  is never echoed, and endings come only from engine state.
- **Abuse limits.** `MAX_ACTIVE_CALLS`, `MAX_CALL_MS`, 32-bit pairing codes, and `/ws/watch` per-IP rate limiting bound cost per deployment.

## Honest limits

- Caller memory is a JSON file: fine for one instance, not for horizontal scaling (swap in Redis/Postgres).
- Speech recognition quality depends on the caller's line; noisy calls can mishear codes, which is why codes are
  entered on the keypad, not spoken.
- Gemini latency varies; the engine falls back to scripted lines on timeout, which keeps pacing but is less varied.
- English only, US voice. Twilio trial accounts can only call verified numbers.
- The `/watch` UI pairs to a call by a short code; it is a demo companion, not an authenticated dashboard.

## License

MIT
