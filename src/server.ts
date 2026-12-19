import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TriageEngine } from './triageEngine.ts';
import { verifyTwilioSignature } from './twilioSignature.ts';
import type { TwilioParams } from './twilioSignature.ts';
import { acceptWebSocketUpgrade } from './wsServer.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const PUBLIC_INDEX_PATH = join(__dirname, '..', 'public', 'index.html');

const E164_REGEX = /^\+[1-9]\d{6,14}$/;
const DEFAULT_WELCOME =
  'RelayOps Voice Guardian connected. Ask for service status, open an incident ticket, request a PIN-gated rollback, or say escalate to human engineer.';

export interface RelayOpsServerOptions {
  host?: string;
  port?: number;
  authToken?: string;
  accountSid?: string;
  fromNumber?: string;
  publicBaseUrl?: string;
  dtmfPin?: string;
  openAiApiKey?: string;
  geminiApiKey?: string;
  streamDelayMs?: number;
}

export interface RelayOpsServerHandle {
  server: Server;
  engine: TriageEngine;
  listen: (port?: number, host?: string) => Promise<{ host: string; port: number; url: string; wsUrl: string }>;
  close: () => Promise<void>;
}

function escapeXml(val: string): string {
  return val
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function readBody(req: IncomingMessage, maxBytes = 256 * 1024): Promise<string> {
  return new Promise((resolveBody, rejectBody) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        rejectBody(new Error('payload_too_large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolveBody(Buffer.concat(chunks).toString('utf8')));
    req.on('error', rejectBody);
  });
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(payload);
}

function getRequestOrigin(req: IncomingMessage, publicBaseUrl?: string): { httpOrigin: string; wsOrigin: string } {
  if (publicBaseUrl) {
    const clean = publicBaseUrl.replace(/\/+$/, '');
    const ws = clean.startsWith('https://')
      ? clean.replace(/^https:\/\//, 'wss://')
      : clean.replace(/^http:\/\//, 'ws://');
    return { httpOrigin: clean, wsOrigin: ws };
  }
  const forwardedProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
  const isHttps = forwardedProto === 'https';
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '127.0.0.1:8787')
    .split(',')[0]
    .trim();
  return {
    httpOrigin: `${isHttps ? 'https' : 'http'}://${host}`,
    wsOrigin: `${isHttps ? 'wss' : 'ws'}://${host}`,
  };
}

function parseFormParams(rawBody: string): TwilioParams {
  const params: TwilioParams = {};
  const sp = new URLSearchParams(rawBody);
  for (const [k, v] of sp.entries()) {
    params[k] = v;
  }
  return params;
}

export function createRelayOpsServer(options: RelayOpsServerOptions = {}): RelayOpsServerHandle {
  const authToken = options.authToken ?? process.env.TWILIO_AUTH_TOKEN ?? '';
  const accountSid = options.accountSid ?? process.env.TWILIO_ACCOUNT_SID ?? '';
  const fromNumber = options.fromNumber ?? process.env.TWILIO_PHONE_NUMBER ?? '';
  const publicBaseUrl = options.publicBaseUrl ?? process.env.PUBLIC_BASE_URL ?? '';
  const streamDelayMs = options.streamDelayMs ?? 0;

  const sseClients = new Set<ServerResponse>();

  const broadcastSse = (eventType: string, payload: unknown): void => {
    const frame = `event: ${eventType}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const client of sseClients) {
      if (!client.writableEnded && !client.destroyed) {
        client.write(frame);
      } else {
        sseClients.delete(client);
      }
    }
  };

  const engine = new TriageEngine({
    dtmfPin: options.dtmfPin,
    openAiApiKey: options.openAiApiKey,
    geminiApiKey: options.geminiApiKey,
    onEvent: broadcastSse,
  });

  const server = createServer(async (req, res) => {
    const method = (req.method || 'GET').toUpperCase();
    const rawUrl = req.url || '/';
    const parsedUrl = new URL(rawUrl, 'http://127.0.0.1');
    const pathname = parsedUrl.pathname;

    try {
      if (method === 'GET' && pathname === '/') {
        const html = readFileSync(PUBLIC_INDEX_PATH, 'utf8');
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(html);
        return;
      }

      if (method === 'GET' && pathname === '/health') {
        const summary = engine.getTelemetrySummary();
        sendJson(res, 200, {
          status: 'ok',
          service: 'relayops-voice-guardian',
          mode: accountSid && authToken && fromNumber ? 'twilio-live' : 'local-simulation',
          twilioSignatureEnforcement: Boolean(authToken),
          llmProvider: engine.getLlmProvider(),
          activeSessions: summary.activeCalls,
          servicesCount: engine.listServices().length,
          incidentsCount: engine.listIncidents().length,
          timestamp: new Date().toISOString(),
        });
        return;
      }

      if ((method === 'GET' || method === 'POST') && pathname === '/twiml/voice') {
        const { httpOrigin, wsOrigin } = getRequestOrigin(req, publicBaseUrl);
        let params: TwilioParams = {};
        if (method === 'POST') {
          const contentType = String(req.headers['content-type'] || '').toLowerCase();
          const rawBody = await readBody(req);
          if (contentType.includes('application/x-www-form-urlencoded')) {
            params = parseFormParams(rawBody);
          } else if (rawBody.trim().startsWith('{')) {
            // Allow JSON only when Twilio signature enforcement is off (local inspector preview).
            if (authToken) {
              sendJson(res, 403, { error: 'invalid_twilio_signature' });
              return;
            }
          }
        } else {
          for (const [k, v] of parsedUrl.searchParams.entries()) {
            params[k] = v;
          }
        }

        if (authToken) {
          const fullUrl = `${httpOrigin}${pathname}${method === 'GET' ? parsedUrl.search : ''}`;
          const sigHeader = req.headers['x-twilio-signature'];
          const sigValue = Array.isArray(sigHeader) ? sigHeader[0] : sigHeader;
          const ok = verifyTwilioSignature(authToken, sigValue, fullUrl, method === 'POST' ? params : {});
          if (!ok) {
            sendJson(res, 403, {
              error: 'invalid_twilio_signature',
              message: 'X-Twilio-Signature validation failed.',
            });
            return;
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

        res.writeHead(200, {
          'Content-Type': 'text/xml; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(xml);
        return;
      }

      if (method === 'POST' && pathname === '/api/outbound-call') {
        const rawBody = await readBody(req);
        let payload: { to?: unknown; from?: unknown; reason?: unknown };
        try {
          payload = JSON.parse(rawBody || '{}') as { to?: unknown; from?: unknown; reason?: unknown };
        } catch {
          sendJson(res, 400, { error: 'invalid_json', message: 'Request body must be valid JSON.' });
          return;
        }

        const to = typeof payload.to === 'string' ? payload.to.trim() : '';
        const from = typeof payload.from === 'string' && payload.from.trim() ? payload.from.trim() : fromNumber || '+15005550006';
        const reason = typeof payload.reason === 'string' ? payload.reason.trim() : 'Automated SRE incident check';

        if (!E164_REGEX.test(to)) {
          sendJson(res, 400, {
            error: 'invalid_phone_number',
            message: 'Field "to" must be a valid E.164 phone number (e.g. +14155550199).',
          });
          return;
        }

        const { httpOrigin } = getRequestOrigin(req, publicBaseUrl);
        const twimlUrl = `${httpOrigin}/twiml/voice`;

        if (accountSid && authToken && fromNumber) {
          const authHeader = Buffer.from(`${accountSid}:${authToken}`, 'utf8').toString('base64');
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
            sendJson(res, 502, {
              ok: false,
              mode: 'twilio-live',
              status: twilioRes.status,
              error: 'twilio_api_error',
              detail: text.slice(0, 400),
            });
            return;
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
          broadcastSse('outbound_call', result);
          sendJson(res, 200, result);
          return;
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
        broadcastSse('outbound_call', simResult);
        sendJson(res, 200, simResult);
        return;
      }

      if (method === 'POST' && pathname === '/api/demo-reset') {
        if (authToken) {
          sendJson(res, 403, {
            error: 'demo_reset_disabled',
            message: 'Demo reset is disabled when TWILIO_AUTH_TOKEN is configured.',
          });
          return;
        }
        const summary = engine.resetDemoState();
        sendJson(res, 200, { ok: true, summary });
        return;
      }

      if (method === 'GET' && pathname === '/api/services') {
        sendJson(res, 200, { services: engine.listServices() });
        return;
      }

      if (method === 'GET' && pathname === '/api/incidents') {
        sendJson(res, 200, { incidents: engine.listIncidents() });
        return;
      }

      if (method === 'GET' && pathname === '/api/sessions') {
        sendJson(res, 200, { sessions: engine.listSessions() });
        return;
      }

      if (method === 'GET' && pathname === '/api/events') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
        });
        res.write(`event: snapshot\ndata: ${JSON.stringify(engine.getTelemetrySummary())}\n\n`);
        sseClients.add(res);
        const keepAlive = setInterval(() => {
          if (!res.writableEnded && !res.destroyed) {
            res.write(': keepalive\n\n');
          }
        }, 15000);
        req.on('close', () => {
          clearInterval(keepAlive);
          sseClients.delete(res);
        });
        return;
      }

      sendJson(res, 404, { error: 'not_found', path: pathname });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'internal_error';
      if (msg === 'payload_too_large') {
        sendJson(res, 413, { error: 'payload_too_large' });
        return;
      }
      sendJson(res, 500, { error: 'internal_error', message: msg });
    }
  });

  server.on('upgrade', (req, socket, head) => {
    const parsed = new URL(req.url || '/', 'http://127.0.0.1');
    if (parsed.pathname !== '/ws/conversation-relay') {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const ws = acceptWebSocketUpgrade(req, socket, head);
    if (!ws) return;

    const session = engine.createSession();
    let chain = Promise.resolve();

    ws.onMessage((rawText) => {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(rawText) as Record<string, unknown>;
      } catch {
        ws.sendJson({ type: 'text', token: 'Invalid JSON message received.', last: true });
        return;
      }

      // Process interrupt immediately so active streamed output halts without waiting behind queue.
      if (String(msg.type || '').toLowerCase() === 'interrupt') {
        void engine.handleRelayMessage(session, msg, (out) => ws.sendJson(out), streamDelayMs);
        return;
      }

      chain = chain.then(() =>
        engine.handleRelayMessage(session, msg, (out) => ws.sendJson(out), streamDelayMs).then(() => undefined)
      );
    });

    ws.onClose(() => {
      engine.markSessionEnded(session);
    });
  });

  return {
    server,
    engine,
    listen: (port = options.port ?? 8787, host = options.host ?? '127.0.0.1') =>
      new Promise((resolveListen, rejectListen) => {
        server.once('error', rejectListen);
        server.listen(port, host, () => {
          server.removeListener('error', rejectListen);
          const addr = server.address();
          const boundPort = typeof addr === 'object' && addr ? addr.port : port;
          const boundHost = host === '0.0.0.0' ? '127.0.0.1' : host;
          resolveListen({
            host: boundHost,
            port: boundPort,
            url: `http://${boundHost}:${boundPort}`,
            wsUrl: `ws://${boundHost}:${boundPort}/ws/conversation-relay`,
          });
        });
      }),
    close: () =>
      new Promise((resolveClose) => {
        for (const client of sseClients) {
          client.end();
        }
        sseClients.clear();
        server.close(() => resolveClose());
      }),
  };
}

const isEntrypoint =
  process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isEntrypoint) {
  const port = Number(process.env.PORT || 8787);
  const host = process.env.HOST || '127.0.0.1';
  const app = createRelayOpsServer({
    host,
    port,
    streamDelayMs: Number(process.env.RELAYOPS_STREAM_DELAY_MS || 18),
  });
  app.listen(port, host).then((info) => {
    console.log(`[relayops-voice-guardian] Listening on ${info.url}`);
    console.log(`[relayops-voice-guardian] ConversationRelay WS: ${info.wsUrl}`);
    console.log(`[relayops-voice-guardian] TwiML Webhook: ${info.url}/twiml/voice`);
    console.log(`[relayops-voice-guardian] LLM Provider: ${app.engine.getLlmProvider()}`);
  });
}
