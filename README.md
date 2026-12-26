![Voxa: real-time AI tutoring over an ordinary phone call](docs/header.png)

# Voxa

A real-time AI tutor over an ordinary phone line. The caller needs no app, data plan or smartphone. Voxa has to hold a natural conversation through narrow 8 kHz phone audio, stop the moment it is interrupted, answer in the caller's own language, and remember them on the next call.

Built by Kaza-Zack Kazirukanyo and Mahmoud "Mansy" Hafez. Started at the 2026 Hesburgh Libraries Hackathon, University of Notre Dame.

## A call, end to end

1. Someone dials the Twilio number. Voxa greets them in several languages and carries on in the one they answer in.
2. They say what they want to learn: a language, algebra, chess, public speaking.
3. They talk. If the caller interrupts, Voxa stops speaking and listens.
4. After the call, Voxa saves the caller's name, language and goal, so the next call picks up from there.

## Architecture

```
 phone ──► Twilio ──► POST /api/incoming-call ──► returns TwiML with a stream URL
             │
             │  WebSocket, 8 kHz mu-law
             ▼
        realtime-bridge.ts ◄── WebSocket, 24 kHz PCM16 ──► OpenAI Realtime API
             │
             ▼
        Postgres: callers, sessions, turns
```

One Node process bridges two live WebSockets per call. Express handles the webhook, and the same HTTP server upgrades `/api/media-stream` for the audio.

## Audio handling

**Two audio formats.** Phone networks carry 8 kHz, 8-bit mu-law. The model speaks 24 kHz, 16-bit PCM. [`audio.ts`](artifacts/api-server/src/voxa/audio.ts) implements G.711 mu-law directly and changes the rate by a factor of three. Going down, it averages each group of three samples, because keeping every third one folds high frequencies back into the voice as noise.

**Uneven chunks.** The model sends audio in pieces of any length, and a piece can end halfway through a sample. The converter keeps the leftover bytes for the next piece, so there are no clicks at the joins.

**Interruptions.** Twilio buffers several seconds of speech ahead of the caller. When the model detects the caller talking, the bridge clears that buffer and drops any half-converted audio, so Voxa goes quiet at once.

**Early audio.** Callers often speak before the model's session is ready. That audio is queued and replayed when the session opens.

**Caller memory.** The phone number is the identity. When the call ends, a second model reads the transcript and extracts a small profile as JSON. A field the caller did not mention stays empty.

## Run it

Needs Node 24, pnpm, a Twilio number, an OpenAI API key and a Postgres database.

```bash
pnpm install
pnpm --filter @workspace/api-server run dev
```

| Variable | Purpose |
|---|---|
| `PORT` | Port to listen on |
| `PUBLIC_URL` | Public `https://` address that Twilio can reach |
| `OPENAI_API_KEY` | Realtime voice and profile extraction |
| `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN` | Ending the call |
| `SUPABASE_DATABASE_URL` or `DATABASE_URL` | Postgres |

Set the Twilio number's voice webhook to `POST https://<PUBLIC_URL>/api/incoming-call`. Tables are created on first start.

```bash
pnpm run typecheck
pnpm --filter @workspace/api-server test
```

## Known gaps

- The webhook does not check Twilio's request signature yet, so it should not face the open internet as it is.
- Database TLS does not verify the server certificate.
- Lesson progress still counts the phases of an earlier fixed lesson, while the conversation itself is open-ended.

## Layout

```
artifacts/api-server/src/voxa/realtime-bridge.ts   the call bridge
artifacts/api-server/src/voxa/audio.ts             mu-law and rate conversion
artifacts/api-server/src/voxa/storage.ts           callers, sessions, turns
artifacts/api-server/src/routes/twilio.ts          the incoming-call webhook
schema.sql                                         full schema with views
```
