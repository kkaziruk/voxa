# Voxa — Technical Change Document
**To:** Voxa Engineering Team  
**Purpose:** Review and approval of changes made to deliver a working end-to-end call system  
**Date:** April 18, 2026

---

## What Was Asked For

A phone-call-based language learning system where:
- A user calls a Twilio number
- An AI voice tutor speaks to them
- The user speaks back
- The AI listens, responds, and guides them through a structured lesson
- The call ends naturally after the lesson is complete

---

## What the Original Codebase Had

The original repo had the individual building blocks (Whisper transcription, TTS synthesis, GPT orchestration) but they were **not connected to anything**. Specifically:

- No route to receive incoming Twilio calls
- No WebSocket handler for real-time audio
- The server required Redis and PostgreSQL to start — crashing without them
- `app.ts` was missing entirely
- The AI prompt had no lesson structure — it was a general chatbot

The result: a server that starts with a single `/health` endpoint and ignores every phone call.

---

## What Was Changed and Why

### 1. `src/index.ts` — Server Entry Point

**What we changed:** Replaced the simple `app.listen()` call with an HTTP server that handles both regular HTTP requests and WebSocket connections on the same port.

**Why:** Twilio Media Streams work over WebSocket. Express does not natively handle WebSocket upgrades. We attach a WebSocket server in `noServer` mode and intercept upgrade requests to `/api/media-stream`, routing them to the media bridge. Without this, real-time audio streaming is impossible.

---

### 2. `src/routes/twilio.ts` — New File

**What we added:** A single route: `POST /api/incoming-call`.

**Why:** This is the entry point for every phone call. When someone calls your Twilio number, Twilio makes an HTTP POST to this URL. The server responds with TwiML (Twilio's XML format) that instructs Twilio to open a real-time audio stream back to our server. Without this route, Twilio has nowhere to send the call and every incoming call is silently dropped.

The TwiML response looks like this:
```xml
<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Connect>
    <Stream url="wss://your-domain/api/media-stream" />
  </Connect>
</Response>
```

The WebSocket URL is constructed automatically from the server's environment — no hardcoding required.

---

### 3. `src/voxa/media-bridge.ts` — New File (Replaces `src/modules/media-bridge/index.ts`)

**What we added:** A complete WebSocket handler that manages the full audio pipeline for one phone call.

**Why the original was broken:** The original media bridge imported Redis for call state and PostgreSQL for saving turns and ending sessions. Without both services running, every call crashed at the infrastructure layer before any audio was processed.

**What ours does instead:**
- No Redis, no database — all state is held in memory for the duration of the call
- Receives audio chunks from Twilio (20ms mulaw 8kHz packets)
- Accumulates chunks and starts a 700ms silence timer after each one
- When silence is detected, sends the accumulated audio to Whisper for transcription
- Passes the transcript to the orchestrator to get the AI's response
- Sends the response to TTS to generate audio
- Streams the audio back to Twilio so the caller hears it
- Sends the welcome greeting the instant the call connects (the original did not do this)
- After the final lesson phase, calls the Twilio REST API to hang up cleanly

---

### 4. `src/voxa/lesson.ts` — New File (Replaces Redis)

**What we added:** An in-memory store using a JavaScript `Map` keyed by Twilio's `callSid`.

**Why:** The original used Redis to store call state between turns. Redis requires a running Redis server — on Railway this means adding a Redis add-on and setting `REDIS_URL`. For call state that only needs to live for the duration of one phone call, this is unnecessary infrastructure. A `Map` is instantaneous, has no external dependencies, and is cleaned up automatically when the call ends.

Each call's state tracks:
- Current lesson phase (`welcome` → `phrase_1` → `phrase_2` → `phrase_3` → `goodbye`)
- Turn count
- Conversation history (last 10 messages)

---

### 5. `src/voxa/orchestrator.ts` — New File (Replaces `src/modules/orchestrator/index.ts`)

**What we added:** A phase-aware GPT-4o integration with a different prompt for each lesson stage.

**Why the original was insufficient:** The original orchestrator treated every turn identically. It had a `detectModeIfNeeded` function that tried to infer the conversation mode from free text, but there was no concept of "we are on phrase 2 now" or "this is the closing turn." The AI had no lesson plan.

**What ours does instead:** Each lesson phase gets a specific system prompt that tells GPT exactly what to do:

- `welcome`: Greet the user, introduce the lesson, say the first phrase, ask them to repeat
- `phrase_1`: Evaluate their attempt at phrase 1, introduce phrase 2, ask them to repeat
- `phrase_2`: Evaluate their attempt at phrase 2, introduce phrase 3, ask them to repeat
- `phrase_3`: Evaluate, give the full challenge ("now combine them"), ask them to try
- `goodbye`: Congratulate, recap what they learned, sign off in Spanish and English

The AI always knows exactly where it is in the lesson and what it should say next.

---

### 6. `src/voxa/stt.ts` — New File (Functionally Similar, One Fix)

**What we changed:** The logic is the same as the original — build a WAV header around Twilio's raw mulaw audio, send to Whisper, return the transcript.

**One fix made:** The original created the OpenAI client at module load time (`const openai = new OpenAI(...)`). If `OPENAI_API_KEY` is missing, this throws immediately and crashes the server on startup. We use lazy initialization — the client is only created when a call actually arrives. This means the server starts cleanly regardless of whether the key is present.

---

### 7. `src/voxa/tts.ts` — New File (Functionally Similar, One Fix)

**What we changed:** Same pipeline as the original — call OpenAI TTS, receive 24kHz PCM audio, downsample to 8kHz mulaw for Twilio.

**Same fix applied:** Lazy client initialization so the server does not crash at startup.

---

## What We Did NOT Change

- The Whisper model used (`whisper-1`) — same as original
- The TTS model (`tts-1`, voice `nova`) — same as original  
- The GPT model (`gpt-4o`) — same as original
- The audio format pipeline (mulaw ↔ PCM conversion) — same as original
- The silence detection approach (chunk accumulation + timeout) — same as original

The core audio processing logic was sound. What was missing was the infrastructure layer that connects it all together.

---

## What Is Still Needed to Go Live

1. **Add secrets** — `OPENAI_API_KEY`, `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_PHONE_NUMBER` must be set as environment variables wherever the server is hosted
2. **Configure Twilio** — In the Twilio console, point your phone number's incoming call webhook to `POST https://your-domain/api/incoming-call`
3. **Rotate the Supabase password** — The original `.env.example` contained a live database credential that is still publicly visible on GitHub

Once those three things are done, the call system works end-to-end.

---

## Approval Checklist

- [ ] Server starts without Redis or PostgreSQL
- [ ] `POST /api/incoming-call` returns valid TwiML
- [ ] WebSocket at `/api/media-stream` accepts Twilio Media Stream connections
- [ ] Caller audio is transcribed by Whisper
- [ ] GPT generates lesson-phase-appropriate responses
- [ ] TTS audio streams back to the caller
- [ ] Call ends naturally after the goodbye phase
- [ ] Supabase credential rotated and removed from `.env.example`
