import { CONSOLE_HTML } from './consoleHtml.ts';
import { TriageEngine } from './triageEngine.ts';
import { verifyTwilioSignatureWeb } from './twilioSignatureWeb.ts';
import type { TwilioWebParams } from './twilioSignatureWeb.ts';

const E164_REGEX = /^\+[1-9]\d{6,14}$/;
const DEFAULT_WELCOME =
  'RelayOps Voice Guardian connected. Ask for service status, open an incident ticket, request a PIN-gated rollback, or say escalate to human engineer.';

export interface WorkerWebSocket {
  accept: () => void;
  send: (data: string) => void;
  close: (code?: number, reason?: string) => void;
  addEventListener: (
    type: string,
    listener: (event: { data?: unknown; code?: number; reason?: string }) => void
  ) => void;
}

export interface DurableObjectIdLike {
  toString: () => string;
}

export interface DurableObjectStubLike {
  fetch: (request: Request) => Promise<Response>;
}

export interface DurableObjectNamespaceLike {
  idFromName: (name: string) => DurableObjectIdLike;
  get: (id: DurableObjectIdLike) => DurableObjectStubLike;
}

export interface DurableObjectStateLike {
  id?: DurableObjectIdLike;
  waitUntil?: (promise: Promise<unknown>) => void;
}

export interface RelayOpsWorkerEnv {
  RELAYOPS_COORDINATOR: DurableObjectNamespaceLike;
  TWILIO_AUTH_TOKEN?: string;
  TWILIO_ACCOUNT_SID?: string;
  TWILIO_PHONE_NUMBER?: string;
  PUBLIC_BASE_URL?: string;
  RELAYOPS_DTMF_PIN?: string;
  OPENAI_API_KEY?: string;
  GEMINI_API_KEY?: string;
}

export type WebSocketPairFactory = () => [WorkerWebSocket, WorkerWebSocket];

function escapeXml(val: string): string {
  return val
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}

function getOrigins(request: Request, env: RelayOpsWorkerEnv): { httpOrigin: string; wsOrigin: string } {
  if (env.PUBLIC_BASE_URL) {
    const clean = env.PUBLIC_BASE_URL.replace(/\/+$/, '');
    const ws = clean.startsWith('https://')
      ? clean.replace(/^https:\/\//, 'wss://')
      : clean.replace(/^http:\/\//, 'ws://');
    return { httpOrigin: clean, wsOrigin: ws };
  }
  const url = new URL(request.url);
  const forwardedProto = (request.headers.get('x-forwarded-proto') || '').split(',')[0].trim();
  const isHttps = forwardedProto === 'https' || url.protocol === 'https:';
  const host = (request.headers.get('x-forwarded-host') || request.headers.get('host') || url.host)
    .split(',')[0]
    .trim();
  return {
    httpOrigin: `${isHttps ? 'https' : 'http'}://${host}`,
    wsOrigin: `${isHttps ? 'wss' : 'ws'}://${host}`,
  };
}

function parseFormParams(rawBody: string): TwilioWebParams {
  const params: TwilioWebParams = {};
  const sp = new URLSearchParams(rawBody);
  for (const [k, v] of sp.entries()) {
    params[k] = v;
  }
  return params;
}

function createPairFromGlobal(): [WorkerWebSocket, WorkerWebSocket] {
  const PairCtor = (globalThis as unknown as {
    WebSocketPair?: new () => { 0: WorkerWebSocket; 1: WorkerWebSocket };
  }).WebSocketPair;
  if (!PairCtor) {
    throw new Error('WebSocketPair is not available in this runtime.');
  }
  const pair = new PairCtor();
  return [pair[0], pair[1]];
}

function createWebSocketUpgradeResponse(client: WorkerWebSocket): Response {
  try {
    return new Response(null, {
      status: 101,
      webSocket: client,
    } as ResponseInit);
  } catch {
    // Node/Undici disallows status 101 in standard Response constructor; return structural response for unit-test harnesses.
    return {
      status: 101,
      ok: false,
      webSocket: client,
      headers: new Headers({ Upgrade: 'websocket', Connection: 'Upgrade' }),
    } as unknown as Response;
  }
}

export class RelayOpsCoordinator {
  private readonly state: DurableObjectStateLike;
  private readonly env: RelayOpsWorkerEnv;
  private readonly engine: TriageEngine;
  private readonly sseControllers: Set<ReadableStreamDefaultController<Uint8Array>>;
  private readonly pairFactory: WebSocketPairFactory;
  private readonly encoder: TextEncoder;

  constructor(
    state: DurableObjectStateLike,
    env: RelayOpsWorkerEnv,
    pairFactory?: WebSocketPairFactory
  ) {
    this.state = state;
    this.env = env;
    this.sseControllers = new Set();
    this.pairFactory = pairFactory ?? createPairFromGlobal;
    this.encoder = new TextEncoder();

    this.engine = new TriageEngine({
      dtmfPin: env.RELAYOPS_DTMF_PIN,
      openAiApiKey: env.OPENAI_API_KEY,
      geminiApiKey: env.GEMINI_API_KEY,
      onEvent: (eventType, payload) => this.broadcastSse(eventType, payload),
    });
  }

  private broadcastSse(eventType: string, payload: unknown): void {
    const encoded = this.encoder.encode(`event: ${eventType}\ndata: ${JSON.stringify(payload)}\n\n`);
    for (const ctrl of this.sseControllers) {
      try {
        ctrl.enqueue(encoded);
      } catch {
        this.sseControllers.delete(ctrl);
      }
    }
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const pathname = url.pathname;
    const method = request.method.toUpperCase();
    const authToken = this.env.TWILIO_AUTH_TOKEN || '';
    const accountSid = this.env.TWILIO_ACCOUNT_SID || '';
    const fromNumber = this.env.TWILIO_PHONE_NUMBER || '';

    try {
      if (method === 'GET' && pathname === '/') {
        return new Response(CONSOLE_HTML, {
          status: 200,
          headers: {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-store',
          },
        });
      }

      if (method === 'GET' && pathname === '/health') {
        const summary = this.engine.getTelemetrySummary();
        return jsonResponse(200, {
          status: 'ok',
          service: 'relayops-voice-guardian',
          runtime: 'cloudflare-worker-do',
          durableObjectId: this.state.id ? this.state.id.toString() : 'global-coordinator',
          mode: accountSid && authToken && fromNumber ? 'twilio-live' : 'local-simulation',
          twilioSignatureEnforcement: Boolean(authToken),
          llmProvider: this.engine.getLlmProvider(),
          activeSessions: summary.activeCalls,
          servicesCount: this.engine.listServices().length,
          incidentsCount: this.engine.listIncidents().length,
          timestamp: new Date().toISOString(),
        });
      }

      if ((method === 'GET' || method === 'POST') && pathname === '/twiml/voice') {
        const { httpOrigin, wsOrigin } = getOrigins(request, this.env);
        let params: TwilioWebParams = {};
        if (method === 'POST') {
          const contentType = (request.headers.get('content-type') || '').toLowerCase();
          const rawBody = await request.text();
          if (contentType.includes('application/x-www-form-urlencoded')) {
            params = parseFormParams(rawBody);
          } else if (rawBody.trim().startsWith('{') && authToken) {
            return jsonResponse(403, { error: 'invalid_twilio_signature' });
          }
        } else {
          for (const [k, v] of url.searchParams.entries()) {
            params[k] = v;
          }
        }

        if (authToken) {
          const fullUrl = `${httpOrigin}${pathname}${method === 'GET' ? url.search : ''}`;
          const sigHeader = request.headers.get('x-twilio-signature');
          const ok = await verifyTwilioSignatureWeb(
            authToken,
            sigHeader,
            fullUrl,
            method === 'POST' ? params : {}
          );
          if (!ok) {
            return jsonResponse(403, {
              error: 'invalid_twilio_signature',
              message: 'X-Twilio-Signature validation failed.',
            });
          }
        }

        const wsUrl = `${wsOrigin}/ws/conversation-relay`;
        const xml =
          '<?xml version="1.0" encoding="UTF-8"?>\n' +
          '<Response>\n' +
          '  <Connect>\n' +
          `    <ConversationRelay url="${escapeXml(wsUrl)}" welcomeGreeting="${escapeXml(
            DEFAULT_WELCOME
          )}" dtmfDetection="true" interruptible="true" />\n` +
          '  </Connect>\n' +
          '</Response>\n';

        return new Response(xml, {
          status: 200,
          headers: {
            'Content-Type': 'text/xml; charset=utf-8',
            'Cache-Control': 'no-store',
          },
        });
      }

      if (method === 'POST' && pathname === '/api/outbound-call') {
        const rawBody = await request.text();
        let payload: { to?: unknown; from?: unknown; reason?: unknown };
        try {
          payload = JSON.parse(rawBody || '{}') as { to?: unknown; from?: unknown; reason?: unknown };
        } catch {
          return jsonResponse(400, { error: 'invalid_json', message: 'Request body must be valid JSON.' });
        }

        const to = typeof payload.to === 'string' ? payload.to.trim() : '';
        const from =
          typeof payload.from === 'string' && payload.from.trim()
            ? payload.from.trim()
            : fromNumber || '+15005550006';
        const reason =
          typeof payload.reason === 'string' ? payload.reason.trim() : 'Automated SRE incident check';

        if (!E164_REGEX.test(to)) {
          return jsonResponse(400, {
            error: 'invalid_phone_number',
            message: 'Field "to" must be a valid E.164 phone number (e.g. +14155550199).',
          });
        }

        const { httpOrigin } = getOrigins(request, this.env);
        const twimlUrl = `${httpOrigin}/twiml/voice`;

        if (accountSid && authToken && fromNumber) {
          const authHeader = btoa(`${accountSid}:${authToken}`);
          const form = new URLSearchParams({
            To: to,
            From: fromNumber,
            Url: twimlUrl,
            Method: 'POST',
          });
          const twilioRes = await fetch(
            `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(accountSid)}/Calls.json`,
            {
              method: 'POST',
              headers: {
                Authorization: `Basic ${authHeader}`,
                'Content-Type': 'application/x-www-form-urlencoded',
              },
              body: form.toString(),
            }
          );
          const text = await twilioRes.text();
          if (!twilioRes.ok) {
            return jsonResponse(502, {
              ok: false,
              mode: 'twilio-live',
              status: twilioRes.status,
              error: 'twilio_api_error',
              detail: text.slice(0, 400),
            });
          }
          const parsed = JSON.parse(text) as { sid?: string; status?: string };
          const result = {
            ok: true,
            mode: 'twilio-live',
            callSid: parsed.sid || 'unknown',
            status: parsed.status || 'queued',
            to,
            from: fromNumber,
            twimlUrl,
            reason,
          };
          this.broadcastSse('outbound_call', result);
          return jsonResponse(200, result);
        }

        const simResult = {
          ok: true,
          mode: 'simulation',
          callSid: `CA_SIM_${Date.now()}`,
          status: 'simulated',
          to,
          from,
          twimlUrl,
          reason,
          message: 'Twilio credentials not configured; outbound call simulated locally.',
        };
        this.broadcastSse('outbound_call', simResult);
        return jsonResponse(200, simResult);
      }

      if (method === 'POST' && pathname === '/api/demo-reset') {
        if (authToken) {
          return jsonResponse(403, {
            error: 'demo_reset_disabled',
            message: 'Demo reset is disabled when TWILIO_AUTH_TOKEN is configured.',
          });
        }
        const summary = this.engine.resetDemoState();
        return jsonResponse(200, { ok: true, summary });
      }

      if (method === 'GET' && pathname === '/api/services') {
        return jsonResponse(200, { services: this.engine.listServices() });
      }

      if (method === 'GET' && pathname === '/api/incidents') {
        return jsonResponse(200, { incidents: this.engine.listIncidents() });
      }

      if (method === 'GET' && pathname === '/api/sessions') {
        return jsonResponse(200, { sessions: this.engine.listSessions() });
      }

      if (method === 'GET' && pathname === '/api/events') {
        let ctrlRef: ReadableStreamDefaultController<Uint8Array> | null = null;
        const stream = new ReadableStream<Uint8Array>({
          start: (controller) => {
            ctrlRef = controller;
            this.sseControllers.add(controller);
            controller.enqueue(
              this.encoder.encode(`event: snapshot\ndata: ${JSON.stringify(this.engine.getTelemetrySummary())}\n\n`)
            );
          },
          cancel: () => {
            if (ctrlRef) {
              this.sseControllers.delete(ctrlRef);
            }
          },
        });
        return new Response(stream, {
          status: 200,
          headers: {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache, no-transform',
            Connection: 'keep-alive',
          },
        });
      }

      if (method === 'GET' && pathname === '/ws/conversation-relay') {
        const upgrade = (request.headers.get('upgrade') || '').toLowerCase();
        if (upgrade !== 'websocket') {
          return jsonResponse(426, { error: 'upgrade_required', message: 'Expected Upgrade: websocket' });
        }

        const [client, server] = this.pairFactory();
        server.accept();

        const session = this.engine.createSession();
        let chain = Promise.resolve();
        const send = (out: unknown): void => {
          server.send(JSON.stringify(out));
        };

        server.addEventListener('message', (event) => {
          const rawText = typeof event.data === 'string' ? event.data : String(event.data ?? '');
          let msg: Record<string, unknown>;
          try {
            msg = JSON.parse(rawText) as Record<string, unknown>;
          } catch {
            send({ type: 'text', token: 'Invalid JSON message received.', last: true });
            return;
          }

          if (String(msg.type || '').toLowerCase() === 'interrupt') {
            const p = this.engine.handleRelayMessage(session, msg, send, 0);
            if (this.state.waitUntil) this.state.waitUntil(p);
            return;
          }

          chain = chain.then(() => this.engine.handleRelayMessage(session, msg, send, 0).then(() => undefined));
          if (this.state.waitUntil) this.state.waitUntil(chain);
        });

        server.addEventListener('close', () => {
          this.engine.markSessionEnded(session);
        });

        return createWebSocketUpgradeResponse(client);
      }

      return jsonResponse(404, { error: 'not_found', path: pathname });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'internal_error';
      return jsonResponse(500, { error: 'internal_error', message: msg });
    }
  }
}

export default {
  async fetch(request: Request, env: RelayOpsWorkerEnv): Promise<Response> {
    const id = env.RELAYOPS_COORDINATOR.idFromName('global-coordinator');
    const stub = env.RELAYOPS_COORDINATOR.get(id);
    return stub.fetch(request);
  },
};
