# Voxa Codebase — Code Review Report
**Prepared for:** Voxa Engineering Team  
**Reviewer:** External Technical Review  
**Date:** April 18, 2026  
**Repository reviewed:** https://github.com/ZForgotten44/voxa  

---

## Executive Summary

The Voxa codebase has a well-thought-out architecture and shows strong intent. The individual modules (STT, TTS, orchestrator, media bridge) are clearly structured and the audio pipeline logic is sound. However, the project currently cannot start or serve a single phone call due to several critical infrastructure dependencies and missing route registrations. These issues are fixable and the core idea is solid. This report details every problem found and provides specific, actionable recommendations.

---

## Critical Issues — App Does Not Start or Function

### 1. No Twilio Webhook Routes Are Registered

**File:** `src/index.ts`  
**Problem:** The server only registers a `/health` endpoint. There is no `POST /incoming-call` route that Twilio can hit when a user calls your number, and no WebSocket route at `/media-stream` to receive the audio stream. Without these, Twilio has nowhere to send the call and the entire system is inert.  
**Recommendation:** Register a `POST /incoming-call` route that returns TwiML with a `<Connect><Stream>` element pointing to your WebSocket endpoint. Register the WebSocket endpoint using the `ws` package in `noServer` mode, attached to the HTTP server's `upgrade` event. Example TwiML response:
```xml
<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Connect>
    <Stream url="wss://your-domain.com/media-stream" />
  </Connect>
</Response>
```

---

### 2. Server Crashes on Startup Without Redis and PostgreSQL

**Files:** `src/config/index.ts`, `src/modules/memory/redis.ts`, `src/modules/memory/callers.ts`  
**Problem:** `config/index.ts` calls `required('DATABASE_URL')` which throws immediately if the variable is not present. Separately, `redis.ts` imports `ioredis` and connects to Redis at module load time. If either service is unavailable, the Node process exits before handling a single request. For any developer trying to run this locally or test it, both a PostgreSQL instance and a Redis instance must be running or the app is dead on arrival.  
**Recommendation:** Either:  
- **(Preferred for MVP)** Replace Redis with an in-memory `Map` keyed by `callSid` for call state, and remove the database dependency entirely. Phone call sessions are ephemeral — there is no meaningful data to persist during a call. A `Map` is simpler, faster, and has no external dependencies.  
- **(If persistence is required)** Make both connections optional and lazy — do not connect at startup. Connect only when a request actually needs the resource, and degrade gracefully if unavailable.

---

### 3. `src/app.ts` Does Not Exist

**File:** `src/index.ts` (imports `./app`), `src/app.ts` (missing)  
**Problem:** `index.ts` imports `app` from `./app`, but `app.ts` is absent from the repository (returns 404 on GitHub). The server cannot start.  
**Recommendation:** Create `app.ts` to configure the Express instance — middleware (body parser, CORS, logging), route mounting, and export the app. Keep `index.ts` for server startup only (port binding, WebSocket server setup).

---

### 4. Real Database Credentials Exposed in `.env.example`

**File:** `.env.example`  
**Problem:** The `.env.example` file contains a real, live Supabase connection string including hostname and password:
```
DATABASE_URL=postgresql://postgres.ufdxhlqiredqpsreikwh:5gvM?Twy7-JVjef@aws-1-us-west-2.pooler.supabase.com:6543/postgres
```
This is a **security incident**. Anyone who clones the repository has this credential. Example files are meant to show the format, never real values.  
**Recommendation:**  
1. Immediately rotate the Supabase database password.  
2. Replace the value in `.env.example` with a placeholder: `DATABASE_URL=postgresql://user:password@host:5432/dbname`  
3. Add `.env` (not `.env.example`) to `.gitignore` if it is not already there.  
4. Audit the git history — if the credential was committed at any point, it exists in git history even after removal. Consider using `git filter-branch` or BFG Repo Cleaner to scrub it.

---

## Structural Issues — Code That Will Fail at Runtime

### 5. `media-bridge.ts` Imports Functions That Depend on the Database

**File:** `src/modules/media-bridge/index.ts`  
**Problem:** The media bridge imports `saveTurn` and `endSession` from `../memory/callers`, and `sendFollowUpSms` from `../sms`. Both of these write to PostgreSQL. Even if Redis were working, the moment a call ends, the bridge attempts database writes and SMS sends — both of which will fail without a wired-up database and a correctly configured Twilio account. The call flow silently breaks at teardown.  
**Recommendation:** Decouple the media bridge from persistence. For an MVP, remove the `saveTurn`, `endSession`, and `sendFollowUpSms` calls. If you need persistence later, handle it asynchronously after the call ends and wrap it in try/catch so a database failure never affects the caller experience.

---

### 6. OpenAI Client Instantiated at Module Load

**Files:** `src/modules/stt/index.ts`, `src/modules/tts/index.ts`, `src/modules/orchestrator/index.ts`  
**Problem:** All three modules create an `OpenAI` instance at the top level:
```typescript
const openai = new OpenAI({ apiKey: config.openai.apiKey });
```
The `config` object calls `required('OPENAI_API_KEY')` which throws if the variable is missing. This means importing any of these modules — even in a test or during startup — will crash the process if the key is not set.  
**Recommendation:** Use lazy initialization. Create the client inside a `getClient()` function that is only called when a request actually needs it:
```typescript
let client: OpenAI | null = null;
function getClient(): OpenAI {
  if (!client) client = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
  return client;
}
```
This lets the server start cleanly and surfaces missing-key errors only when a call is actually placed, making the error message much more useful.

---

### 7. No TwiML Response Mechanism After Audio Ends

**File:** `src/modules/media-bridge/index.ts`  
**Problem:** There is no mechanism to end the call from the server side after the lesson or conversation concludes. Closing the WebSocket ends the media stream, but the call itself may remain open (Twilio does not always terminate the call when only the stream closes). The caller is left in silence.  
**Recommendation:** After the final message is sent, use the Twilio REST API to update the call status:
```typescript
await twilioClient.calls(callSid).update({ status: 'completed' });
```
Add a delay (e.g. 4–5 seconds) before calling this so the final audio has time to finish playing before the line drops.

---

## Design Issues — Mismatch With Stated Product Goals

### 8. System Prompt Is for a General Assistant, Not a Language Tutor

**File:** `src/prompts/index.ts`  
**Problem:** The base prompt describes the AI as "Global Dial-In AI — a multilingual phone assistant" that answers general questions about "health, farming, jobs, school, government forms, or anything else." The `tutor` mode prompt tells the AI to "teach one small concept at a time" without any structure, specific curriculum, or progression. There is no concept of a lesson arc — beginning, middle, end — nor any structured phrase teaching.  
**Recommendation:** Replace the open-ended tutor prompt with a phase-based lesson prompt. Define explicit lesson phases (e.g. `welcome`, `phrase_1`, `phrase_2`, `phrase_3`, `goodbye`), store the current phase in call state, and give GPT a specific instruction for each phase — which phrase to introduce, how to give feedback on the user's attempt, and when to move forward. This produces a consistent, repeatable learning experience instead of an open-ended conversation that may never resolve.

---

### 9. Lesson State Has No Phase Progression

**Files:** `src/types/index.ts`, `src/modules/orchestrator/index.ts`  
**Problem:** `CallState` tracks `turnCount` but there is no `phase` field and no logic to advance through lesson stages. The orchestrator uses `detectModeIfNeeded` which infers the conversation mode from free text, but there is no deterministic progression from "introduce phrase" to "evaluate attempt" to "move to next phrase." Every turn is treated the same.  
**Recommendation:** Add a `phase` field to `CallState` typed as a union of your lesson stages. After each user turn, deterministically advance the phase. Pass the current phase to the system prompt so GPT knows exactly what it should be doing this turn. This is the difference between a tutoring session and a chatbot.

---

## Minor Issues

### 10. `DTMF_MODES` Regex Is Incorrect

**File:** `src/modules/orchestrator/index.ts`  
**Problem:** The regex used to detect DTMF digits is:
```typescript
if (/^\[1-4\]$/.test(digit)) {
```
The square brackets are literal here — this tests if the input is literally the string `[1-4]`, not if it is a single digit between 1 and 4. The regex should be:
```typescript
if (/^[1-4]$/.test(digit)) {
```
**Recommendation:** Remove the backslashes before the brackets.

---

### 11. SMS Module Sends Messages Without Consent Check

**File:** `src/modules/sms/index.ts`  
**Problem:** `sendFollowUpSms` sends an SMS after every call. The `CallState` type includes a `consent_sms` field, but the SMS module does not check it before sending. Sending unsolicited SMS messages is a TCPA violation in the United States and similar regulations apply globally.  
**Recommendation:** Add an explicit consent check before calling `client.messages.create`:
```typescript
if (!caller.consent_sms) return;
```
Do not send any SMS unless the user has affirmatively opted in during the call.

---

## Summary Table

| # | Severity | File(s) | Issue |
|---|---|---|---|
| 1 | Critical | `src/index.ts` | No Twilio webhook or WebSocket routes registered |
| 2 | Critical | `src/config/index.ts`, `src/modules/memory/` | Server crashes without Redis + PostgreSQL |
| 3 | Critical | `src/app.ts` | File does not exist |
| 4 | Critical | `.env.example` | Real database credentials committed to public repo |
| 5 | High | `src/modules/media-bridge/index.ts` | Database writes in call teardown path crash silently |
| 6 | High | `src/modules/stt`, `tts`, `orchestrator` | OpenAI client crashes at module load without API key |
| 7 | High | `src/modules/media-bridge/index.ts` | No mechanism to hang up the call after lesson ends |
| 8 | Medium | `src/prompts/index.ts` | System prompt is for general assistant, not structured tutor |
| 9 | Medium | `src/types/index.ts`, `src/modules/orchestrator/index.ts` | No phase progression in lesson state |
| 10 | Low | `src/modules/orchestrator/index.ts` | DTMF regex is broken |
| 11 | Low | `src/modules/sms/index.ts` | SMS sent without checking user consent |
