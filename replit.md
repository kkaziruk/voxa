# Voxa — Phone-Call Language Learning

## Overview

Voxa is a phone-call-based Spanish language tutor. When someone calls your Twilio number, they're connected to an AI voice agent that runs a structured 4-turn coffee-ordering lesson in Spanish.

**Call flow:**
1. User calls the Twilio number
2. Twilio POSTs to `POST /api/incoming-call`
3. Server returns TwiML opening a real-time audio stream (WebSocket)
4. Twilio streams caller audio over the WebSocket to `/api/media-stream`
5. Server accumulates audio chunks → detects silence → transcribes with Whisper
6. GPT-4o generates the tutor's response for the current lesson phase
7. OpenAI TTS converts the response to speech → downsampled to 8kHz mulaw for Twilio
8. Audio is streamed back to the caller
9. After 4 exchanges, the call ends naturally

## Stack

- **Monorepo tool**: pnpm workspaces
- **Node.js version**: 24
- **Package manager**: pnpm
- **TypeScript version**: 5.9
- **API framework**: Express 5
- **WebSocket**: ws (noServer mode, HTTP upgrade)
- **Speech-to-text**: OpenAI Whisper (`whisper-1`)
- **Language model**: OpenAI GPT-4o
- **Text-to-speech**: OpenAI TTS (`tts-1`, voice: nova)
- **Telephony**: Twilio Media Streams
- **State**: In-memory (no database, no Redis)

## Key Endpoints

- `GET  /api/healthz` — health check
- `POST /api/incoming-call` — Twilio voice webhook (returns TwiML)
- `WS   /api/media-stream` — Twilio Media Stream WebSocket

## Required Environment Secrets

Set these in the Replit Secrets panel:

| Secret | Description |
|---|---|
| `OPENAI_API_KEY` | From https://platform.openai.com/api-keys |
| `TWILIO_ACCOUNT_SID` | From https://console.twilio.com (Account Info) |
| `TWILIO_AUTH_TOKEN` | From https://console.twilio.com (Account Info) |

## Twilio Setup

1. Go to https://console.twilio.com → Phone Numbers → Your Number
2. Under "Voice & Fax" → "A Call Comes In":
   - Set to **Webhook**
   - URL: `https://<your-replit-domain>/api/incoming-call`
   - Method: **HTTP POST**
3. Save and call the number!

## Lesson Structure

4 structured turns teaching coffee-ordering phrases in Spanish:
- **Phase 1**: "Un café, por favor" (A coffee, please)
- **Phase 2**: "Con leche, por favor" (With milk, please)
- **Phase 3**: "La cuenta, por favor" (The bill, please)
- **Phase 4**: Full challenge + goodbye

## Key Commands

- `pnpm run typecheck` — full typecheck across all packages
- `pnpm --filter @workspace/api-server run dev` — run API server locally

## Source Layout

```
artifacts/api-server/src/
├── voxa/
│   ├── stt.ts          — Whisper transcription (mulaw WAV → text)
│   ├── tts.ts          — OpenAI TTS → mulaw 8kHz downsampling
│   ├── lesson.ts       — In-memory lesson state & phase management
│   ├── orchestrator.ts — GPT-4o lesson logic & prompts
│   └── media-bridge.ts — WebSocket audio handler (silence detection, flow)
├── routes/
│   ├── health.ts       — /api/healthz
│   ├── twilio.ts       — /api/incoming-call (TwiML)
│   └── index.ts        — route registry
├── app.ts              — Express app setup
└── index.ts            — HTTP server + WebSocket upgrade handler
```
