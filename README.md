# RelayOps Voice Guardian

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Runtime: Cloudflare Workers](https://img.shields.io/badge/Cloudflare%20Workers-Durable%20Objects-F38020)](https://relayops-voice-guardian.relayops-voice-2026.workers.dev)
[![Twilio ConversationRelay](https://img.shields.io/badge/Twilio-ConversationRelay-F22F46)](https://www.twilio.com/docs/voice/conversationrelay)

**Track 1 — *The Voice AI Agent*** (`Twilio Voice AI Hackathon`)  
**Live Deployment:** https://relayops-voice-guardian.relayops-voice-2026.workers.dev  
**TwiML Webhook (`POST`/`GET`):** `https://relayops-voice-guardian.relayops-voice-2026.workers.dev/twiml/voice`  
**ConversationRelay WebSocket:** `wss://relayops-voice-guardian.relayops-voice-2026.workers.dev/ws/conversation-relay`  
**License:** [MIT](./LICENSE)

RelayOps Voice Guardian is an autonomous, phone-first SRE incident triage agent built directly on **Twilio ConversationRelay** and **Cloudflare Workers + SQLite Durable Objects** (`Zero-VPS`, zero external npm dependencies). Callers can check live service health, open SEV1–SEV3 incident tickets, run **DTMF PIN-gated mitigations**, interrupt streamed responses mid-sentence (*barge-in*), and escalate cleanly to tier-two engineers with structured JSON `handoffData`—all synced live to the Operations Console via Server-Sent Events (SSE).

---

## Architecture

```mermaid
flowchart LR
  Caller["On-Call Engineer / Phone Caller"] -->|PSTN / Voice| Twilio["Twilio Voice & ConversationRelay"]
  Twilio -->|"POST /twiml/voice (X-Twilio-Signature HMAC-SHA1)"| Worker["Cloudflare Worker Entrypoint"]
  Worker -->|route| DO["Durable Object: RelayOpsCoordinator (SQLite)"]
  DO -->|"TwiML <ConversationRelay dtmfDetection=true interruptible=true>"| Twilio
  Twilio <-->|"WSS /ws/conversation-relay (setup, prompt, dtmf, interrupt)"| DO
  DO --> Engine["TriageEngine (Deterministic + Optional OpenAI/Gemini)"]
  Engine --> Services["Service Registry (payments-api, auth-gateway, checkout-worker, db-primary)"]
  Engine --> Tickets["Incident Tickets (INC-1001+)"]
  Engine --> Gate["DTMF Security Gate (default PIN: 4289)"]
  Engine --> Handoff["Escalation handoffData (sre-oncall-tier2)"]
  DO -->|"SSE /api/events"| Console["Live Operations Console (GET /)"]
```

```text
Twilio Voice Webhook (HMAC-SHA1 X-Twilio-Signature)
  -> TwiML <Response><Connect><ConversationRelay url="wss://.../ws/conversation-relay" /></Connect></Response>
  -> WSS Cloudflare Durable Object Coordinator (RelayOpsCoordinator, new_sqlite_classes)
  -> TriageEngine:
       * lookup_service_status
       * create_incident_ticket (INC-1001+)
       * execute_mitigation (DTMF PIN Security Gate -> blocks until verified)
       * interrupt (immediate Barge-In stream cancellation)
       * escalate_to_human ({"type": "end", "handoffData": ...})
  -> Live SSE Operations Console (GET / + GET /api/events)
```

---

## Twilio Track 1 Alignment

| Track 1 Criterion | How RelayOps Delivers |
|---|---|
| **Twilio Voice Integration** | Real `<ConversationRelay>` TwiML webhook with `dtmfDetection="true"`, `interruptible="true"`, `X-Twilio-Signature` HMAC-SHA1 verification, and E.164-validated `POST /api/outbound-call`. |
| **Natural Real-Time Interaction** | Chunked `{"type":"text","token":"...","last":false\|true}` token streaming with immediate `interrupt` (*barge-in*) cancellation so callers can cut in naturally. |
| **Real Action & Safety Gate** | Mutates a live service registry and opens `INC-1001`+ tickets, while blocking destructive actions (`rollback`, `restart`, `failover`) until the caller verifies a 4-digit ops PIN via DTMF keypad. |
| **Zero-Friction Deployment** | Zero external npm dependencies; runs identically on **Node.js `>= 22`** (`src/server.ts`) and **Cloudflare Workers Free Tier** (`src/cfWorker.ts` + SQLite Durable Object). |

---

## ConversationRelay Protocol Mapping

| Direction | Message `type` | Behavior |
|---|---|---|
| Inbound | `setup` | Registers `callSid`, `streamSid`, caller/callee, and custom parameters |
| Inbound | `prompt` | Routes intent, invokes tools, streams chunked `text` tokens (`last: false` ... `last: true`) |
| Inbound | `dtmf` | Buffers keypad digits (`*` clears, `#` submits); unlocks & runs pending mitigation on valid PIN |
| Inbound | `interrupt` | Cancels the active response stream immediately and increments `bargeInCount` |
| Inbound | `error` | Logs relay error events to session timeline and emits SSE telemetry |
| Outbound | `text` | Spoken token chunks terminated with `last: true` |
| Outbound | `end` | Transfers call with structured JSON `handoffData` (`incidentIds`, `dtmfVerified`, `bargeInCount`, `queue`) |

---

## HTTP & WebSocket Endpoints

- `GET /` — Live Operations Console & browser WebSocket ConversationRelay simulator
- `GET /health` — Health check (`status`, `runtime`, `mode`, `twilioSignatureEnforcement`, `llmProvider`)
- `GET|POST /twiml/voice` — Returns `<ConversationRelay>` TwiML XML (enforces `X-Twilio-Signature` when `TWILIO_AUTH_TOKEN` is set)
- `POST /api/outbound-call` — Validates E.164 phone numbers; dispatches real Twilio REST call when credentials exist, otherwise honest local simulation
- `GET /api/services` | `GET /api/incidents` | `GET /api/sessions` — Live JSON state snapshots
- `GET /api/events` — Server-Sent Events (`text/event-stream`) live telemetry feed
- `POST /api/demo-reset` — Resets demo registry/tickets cleanly (automatically disabled `403` when `TWILIO_AUTH_TOKEN` is set)
- `WS /ws/conversation-relay` — Bidirectional Twilio ConversationRelay WebSocket

---

## Local Commands & Live Verification

Requires **Node.js `>= 22`** (native TypeScript type stripping; zero `npm install` needed).

```bash
# Run syntax checks (Node + Cloudflare Worker)
npm run check

# Run both Node.js and Cloudflare Worker Durable Object test suites (8/8 tests)
npm test

# Start local Node.js server on http://127.0.0.1:8787
npm start

# Verify the live deployed Cloudflare Worker end-to-end (HTTP, TwiML, WSS, DTMF, barge-in, handoff)
node scripts/verify-live.mjs https://relayops-voice-guardian.relayops-voice-2026.workers.dev
```

---

## Connecting a Live Twilio Voice Number

```bash
wrangler secret put TWILIO_AUTH_TOKEN
wrangler secret put TWILIO_ACCOUNT_SID
wrangler secret put TWILIO_PHONE_NUMBER
wrangler secret put RELAYOPS_DTMF_PIN
# Optional LLM natural phrasing upgrade (falls back deterministically on failure):
# wrangler secret put OPENAI_API_KEY
# wrangler secret put GEMINI_API_KEY

wrangler deploy
```

Point your Twilio Voice Phone Number webhook (**A Call Comes In**) to:

```text
POST https://relayops-voice-guardian.relayops-voice-2026.workers.dev/twiml/voice
```

---

## License

Released under the [MIT License](./LICENSE).
