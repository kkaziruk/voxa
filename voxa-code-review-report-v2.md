# Voxa Codebase — Updated Code Review Report (v2)
**Prepared for:** Voxa Engineering Team  
**Reviewer:** External Technical Review  
**Date:** April 18, 2026  
**Repository:** https://github.com/ZForgotten44/voxa  
**Context:** Updated following Railway integration

---

## What Changed Since v1

One file was added to the repository since the previous review:

**`railway.toml`** — Railway deployment configuration:
```toml
[build]
builder = "NIXPACKS"

[deploy]
startCommand = "npm run build && node dist/index.js"
healthcheckPath = "/health"
healthcheckTimeout = 30
restartPolicyType = "ON_FAILURE"
restartPolicyMaxRetries = 3
```

Nothing else changed. All 11 issues from the v1 report remain open and unresolved.

---

## Railway-Specific Issues (New)

### R1. The TypeScript Build Will Fail on Railway — Deployment Is Broken

**Files:** `railway.toml`, `package.json`, `src/app.ts` (missing)  
**Problem:** Railway's start command is `npm run build && node dist/index.js`. The `build` script runs `tsc` — the TypeScript compiler. TypeScript compilation will fail because `app.ts` does not exist and is imported by `index.ts`. Additionally, every module that calls `required()` from `config/index.ts` (which requires `DATABASE_URL`, `PUBLIC_URL`, etc.) will produce type errors. The Railway build log will show TypeScript errors and the deployment will never reach the run step.  
**Recommendation:** Fix `app.ts` (see Issue #3 from v1 report) before Railway deployment is viable. Also ensure the build step does not hard-fail on missing environment variables at compile time — type errors from unresolved config will block the entire pipeline.

---

### R2. The Real Supabase Database URL Is Still in the Public Repository

**File:** `.env.example`  
**Problem:** This was flagged as Critical in v1 and has not been fixed. The live database connection string with credentials remains committed:
```
DATABASE_URL=postgresql://postgres.ufdxhlqiredqpsreikwh:5gvM?Twy7-JVjef@aws-1-us-west-2.pooler.supabase.com:6543/postgres
```
Railway connecting to the repo does not change this exposure — the credential is publicly visible to anyone who visits the GitHub page right now.  
**Recommendation (urgent):**
1. Go to Supabase → Settings → Database → Reset password **immediately**
2. Replace the value in `.env.example` with `DATABASE_URL=postgresql://user:password@host:5432/dbname`
3. Run `git log --all --full-history -- .env.example` to check if older commits also contain the real credential. If so, use BFG Repo Cleaner to scrub the history, then force-push.

---

### R3. `PUBLIC_URL` Must Be Set in Railway's Environment Variables or Twilio Webhooks Will Break

**Files:** `src/config/index.ts`, `.env.example`, `railway.toml`  
**Problem:** The code requires `PUBLIC_URL` to construct the WebSocket URL that gets returned to Twilio in the TwiML response (`wss://your-domain/media-stream`). The `.env.example` shows the placeholder `PUBLIC_URL=https://your-app.railway.app`. This variable is **not automatically injected by Railway** — you must set it manually in the Railway dashboard. If it is not set, `config/index.ts` throws `Missing required env var: PUBLIC_URL` and the server crashes on every incoming call.  
**Recommendation:** In Railway: go to your service → Variables → add `PUBLIC_URL` set to your Railway deployment URL (e.g. `https://voxa-production.up.railway.app`). Then update your Twilio phone number's webhook URL in the Twilio console to `https://voxa-production.up.railway.app/incoming-call`.

---

### R4. Railway Will Inject `DATABASE_URL` Automatically — But Redis Still Has No Service

**Files:** `.env.example`, `src/modules/memory/redis.ts`  
**Problem:** If you have added a PostgreSQL service to Railway, Railway automatically injects `DATABASE_URL`. That resolves the Postgres credential. However, `REDIS_URL` is not injected automatically. The `redis.ts` module connects to `redis://localhost:6379` by default, which does not exist on Railway. Redis connection will fail silently on every call, causing all call state operations (`saveCallState`, `getCallState`) to return null, which breaks the entire conversation flow.  
**Recommendation:** Either:
- Add a Redis service to Railway (Railway offers Redis as an add-on) and it will inject `REDIS_URL` automatically, OR
- Replace Redis with an in-memory `Map` (strongly recommended for MVP — see v1 Issue #2). This eliminates the Redis dependency entirely and is appropriate for a system where call state is ephemeral.

---

### R5. Health Check Passes But the App Is Still Non-Functional

**File:** `railway.toml` (`healthcheckPath = "/health"`), `src/index.ts`  
**Problem:** Railway considers the deployment healthy as long as `/health` returns 200. The app currently does this. However, the app has no Twilio webhook routes, no WebSocket handler, and no working call flow. Railway will report the deployment as "healthy" and green, giving a false impression that everything is working. A green Railway dashboard does not mean calls work.  
**Recommendation:** Do not treat Railway health as a proxy for end-to-end functionality. After deployment, manually test by calling the Twilio number. The real acceptance test is: call the number → hear the AI speak → be able to respond. Only then is the system working.

---

## Status of v1 Issues

| # | Status | Issue Summary |
|---|---|---|
| 1 | **Still open** | No Twilio webhook or WebSocket routes registered |
| 2 | **Partially addressed** | Railway may inject `DATABASE_URL`, but Redis is still unresolved |
| 3 | **Still open** | `app.ts` does not exist — TypeScript build fails |
| 4 | **Still open — urgent** | Real Supabase credentials still committed to public repo |
| 5 | **Still open** | Database writes in call teardown path will crash silently |
| 6 | **Still open** | OpenAI client crashes at module load without API key |
| 7 | **Still open** | No mechanism to hang up the call after lesson ends |
| 8 | **Still open** | System prompt is for general assistant, not structured tutor |
| 9 | **Still open** | No phase progression in lesson state |
| 10 | **Still open** | DTMF regex broken (`/^\[1-4\]$/` should be `/^[1-4]$/`) |
| 11 | **Still open** | SMS sent without checking `consent_sms` field |

---

## What Needs to Happen Before Railway Deployment Works End-to-End

In priority order:

1. **Rotate the Supabase password immediately** — credentials are public right now.
2. **Create `app.ts`** — TypeScript build fails without it, Railway deploy never starts.
3. **Register `/incoming-call` and `/media-stream` routes** — without these, no call can be received.
4. **Set `PUBLIC_URL` in Railway environment variables** — required for Twilio to know where to send audio.
5. **Resolve Redis** — either add Railway Redis add-on or replace with in-memory `Map`.
6. **Set all required secrets in Railway dashboard**: `OPENAI_API_KEY`, `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_PHONE_NUMBER`.
7. **Point Twilio webhook to Railway URL** — in Twilio console, set the incoming call webhook to your Railway domain.

---

## Positive Observations

- `railway.toml` is correctly structured. The NIXPACKS builder will handle Node.js + TypeScript automatically.
- The health check path `/health` correctly matches the existing endpoint.
- `restartPolicyType = "ON_FAILURE"` is appropriate for a real-time service.
- Railway auto-injecting `DATABASE_URL` removes one manual step.
- The `PORT` handling (`Number(process.env.PORT) || 3000`) is correct — Railway injects `PORT` automatically.
