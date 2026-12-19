import test from 'node:test';
import assert from 'node:assert/strict';
import workerDefault, { RelayOpsCoordinator } from '../src/cfWorker.ts';
import type { RelayOpsWorkerEnv, WorkerWebSocket } from '../src/cfWorker.ts';
import { computeTwilioSignatureWeb } from '../src/twilioSignatureWeb.ts';

class MockSocket extends EventTarget implements WorkerWebSocket {
  private peer: MockSocket | null;
  private accepted: boolean;
  private closed: boolean;
  private queued: string[];

  constructor() {
    super();
    this.peer = null;
    this.accepted = false;
    this.closed = false;
    this.queued = [];
  }

  link(other: MockSocket): void {
    this.peer = other;
  }

  accept(): void {
    this.accepted = true;
    const pending = this.queued.splice(0);
    for (const msg of pending) {
      this.dispatchMessage(msg);
    }
  }

  send(data: string): void {
    if (this.closed || !this.peer || this.peer.closed) return;
    if (!this.peer.accepted) {
      this.peer.queued.push(data);
      return;
    }
    this.peer.dispatchMessage(data);
  }

  close(code = 1000, reason = ''): void {
    if (this.closed) return;
    this.closed = true;
    const ev = new Event('close') as Event & { code?: number; reason?: string };
    ev.code = code;
    ev.reason = reason;
    this.dispatchEvent(ev);
    if (this.peer && !this.peer.closed) {
      this.peer.closed = true;
      const pev = new Event('close') as Event & { code?: number; reason?: string };
      pev.code = code;
      pev.reason = reason;
      this.peer.dispatchEvent(pev);
    }
  }

  private dispatchMessage(data: string): void {
    const ev = new Event('message') as Event & { data?: unknown };
    ev.data = data;
    this.dispatchEvent(ev);
  }
}

class MockWebSocketPair {
  0: WorkerWebSocket;
  1: WorkerWebSocket;

  constructor() {
    const a = new MockSocket();
    const b = new MockSocket();
    a.link(b);
    b.link(a);
    this[0] = a;
    this[1] = b;
  }
}

function createMockEnv(overrides: Partial<RelayOpsWorkerEnv> = {}): RelayOpsWorkerEnv {
  const instances = new Map<string, RelayOpsCoordinator>();
  const env: RelayOpsWorkerEnv = {
    RELAYOPS_COORDINATOR: {
      idFromName(name: string) {
        return { toString: () => name };
      },
      get(id) {
        const key = id.toString();
        let inst = instances.get(key);
        if (!inst) {
          inst = new RelayOpsCoordinator(
            { id },
            env,
            () => {
              const pair = new MockWebSocketPair();
              return [pair[0], pair[1]];
            }
          );
          instances.set(key, inst);
        }
        return inst;
      },
    },
    ...overrides,
  };
  return env;
}

async function collectUntil<T>(
  queue: T[],
  predicate: (items: T[]) => boolean,
  waiter: { notify: (() => void) | null },
  timeoutMs = 2500
): Promise<T[]> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate(queue)) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new Error(`Timed out waiting for MockWebSocketPair frames: ${JSON.stringify(queue)}`);
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, Math.min(remaining, 80));
      waiter.notify = () => {
        clearTimeout(timer);
        resolve();
      };
    });
  }
  return queue;
}

test('CF Worker HTTP routes: /health, /, and /twiml/voice', async () => {
  const env = createMockEnv({ RELAYOPS_DTMF_PIN: '4289' });

  const healthRes = await workerDefault.fetch(new Request('https://relayops.example.workers.dev/health'), env);
  assert.equal(healthRes.status, 200);
  const health = (await healthRes.json()) as Record<string, unknown>;
  assert.equal(health.status, 'ok');
  assert.equal(health.runtime, 'cloudflare-worker-do');
  assert.equal(health.mode, 'local-simulation');
  assert.equal(health.servicesCount, 4);

  const uiRes = await workerDefault.fetch(new Request('https://relayops.example.workers.dev/'), env);
  assert.equal(uiRes.status, 200);
  const html = await uiRes.text();
  assert.match(html, /RelayOps Voice Guardian/);
  assert.match(html, /\/ws\/conversation-relay/);

  const twimlRes = await workerDefault.fetch(
    new Request('https://relayops.example.workers.dev/twiml/voice', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ CallSid: 'CA_CF_1' }).toString(),
    }),
    env
  );
  assert.equal(twimlRes.status, 200);
  assert.match(twimlRes.headers.get('content-type') || '', /xml/);
  const xml = await twimlRes.text();
  assert.match(xml, /<ConversationRelay/);
  assert.match(xml, /wss:\/\/relayops\.example\.workers\.dev\/ws\/conversation-relay/);
  assert.match(xml, /dtmfDetection="true"/);
  assert.match(xml, /interruptible="true"/);
});

test('CF Worker X-Twilio-Signature validation via Web Crypto (403 missing/bad, 200 valid)', async () => {
  const authToken = 'cf_worker_test_token_999';
  const env = createMockEnv({ TWILIO_AUTH_TOKEN: authToken });
  const url = 'https://relayops.example.workers.dev/twiml/voice';
  const params = {
    CallSid: 'CA_CF_SIG',
    From: '+14155550101',
    To: '+15005550006',
  };
  const body = new URLSearchParams(params).toString();

  const missingRes = await workerDefault.fetch(
    new Request(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
    }),
    env
  );
  assert.equal(missingRes.status, 403);

  const tamperedRes = await workerDefault.fetch(
    new Request(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'X-Twilio-Signature': 'bad_sig==',
      },
      body,
    }),
    env
  );
  assert.equal(tamperedRes.status, 403);

  const validSig = await computeTwilioSignatureWeb(authToken, url, params);
  const okRes = await workerDefault.fetch(
    new Request(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'X-Twilio-Signature': validSig,
      },
      body,
    }),
    env
  );
  assert.equal(okRes.status, 200);
  const xml = await okRes.text();
  assert.match(xml, /<ConversationRelay/);
});

test('CF Worker Durable Object WebSocketPair full session: ticket, DTMF gate, PIN unlock, barge-in, escalation', async () => {
  const env = createMockEnv({ RELAYOPS_DTMF_PIN: '4289' });

  const wsRes = (await workerDefault.fetch(
    new Request('https://relayops.example.workers.dev/ws/conversation-relay', {
      headers: { Upgrade: 'websocket' },
    }),
    env
  )) as Response & { webSocket?: WorkerWebSocket };

  assert.equal(wsRes.status, 101);
  assert.ok(wsRes.webSocket, 'Expected client WebSocket attached to 101 response');
  const client = wsRes.webSocket;
  client.accept();

  const received: Array<Record<string, unknown>> = [];
  const waiter: { notify: (() => void) | null } = { notify: null };
  client.addEventListener('message', (ev) => {
    received.push(JSON.parse(String(ev.data)) as Record<string, unknown>);
    if (waiter.notify) {
      const fn = waiter.notify;
      waiter.notify = null;
      fn();
    }
  });

  // 1. Setup
  client.send(
    JSON.stringify({
      type: 'setup',
      callSid: 'CA_CF_E2E_001',
      streamSid: 'MZ_CF_E2E_001',
      from: '+14155550123',
      to: '+15005550006',
    })
  );

  // 2. Open SEV1 ticket -> INC-1001 streamed
  client.send(
    JSON.stringify({
      type: 'prompt',
      voicePrompt: 'Open a SEV1 incident ticket for payments-api',
      lang: 'en-US',
    })
  );
  await collectUntil(received, (items) => items.some((m) => m.type === 'text' && m.last === true), waiter);
  const ticketText = received.filter((m) => m.type === 'text').map((m) => String(m.token || '')).join('');
  assert.match(ticketText, /INC-1001/);
  assert.ok(received.filter((m) => m.type === 'text').length >= 2);
  received.length = 0;

  // 3. Rollback blocked before DTMF
  client.send(
    JSON.stringify({
      type: 'prompt',
      voicePrompt: 'Rollback payments-api now',
      lang: 'en-US',
    })
  );
  await collectUntil(received, (items) => items.some((m) => m.type === 'text' && m.last === true), waiter);
  assert.match(received.map((m) => String(m.token || '')).join(''), /PIN/i);
  const preServices = (await (
    await workerDefault.fetch(new Request('https://relayops.example.workers.dev/api/services'), env)
  ).json()) as { services: Array<{ name: string; status: string }> };
  assert.equal(preServices.services.find((s) => s.name === 'payments-api')?.status, 'degraded');
  received.length = 0;

  // 4. DTMF 4-2-8-9 unlocks & mitigates payments-api -> v2.40.9
  for (const digit of ['4', '2', '8', '9']) {
    client.send(JSON.stringify({ type: 'dtmf', digit }));
  }
  await collectUntil(received, (items) => items.some((m) => m.type === 'text' && m.last === true), waiter);
  const dtmfText = received.filter((m) => m.type === 'text').map((m) => String(m.token || '')).join('');
  assert.match(dtmfText, /verified/i);
  assert.match(dtmfText, /mitigating/i);

  const postServices = (await (
    await workerDefault.fetch(new Request('https://relayops.example.workers.dev/api/services'), env)
  ).json()) as { services: Array<{ name: string; status: string; currentVersion: string }> };
  const payments = postServices.services.find((s) => s.name === 'payments-api');
  assert.equal(payments?.status, 'mitigating');
  assert.equal(payments?.currentVersion, 'v2.40.9');
  received.length = 0;

  // 5. Barge-in interrupt increments bargeInCount === 1
  client.send(JSON.stringify({ type: 'interrupt', utteranceUntilInterrupt: 'PIN verified' }));
  await new Promise((resolve) => setTimeout(resolve, 40));

  const sessPayload = (await (
    await workerDefault.fetch(new Request('https://relayops.example.workers.dev/api/sessions'), env)
  ).json()) as { sessions: Array<{ callSid: string; bargeInCount: number; dtmfVerified: boolean }> };
  const session = sessPayload.sessions.find((s) => s.callSid === 'CA_CF_E2E_001');
  assert.equal(session?.bargeInCount, 1);
  assert.equal(session?.dtmfVerified, true);

  // 6. Escalate emits end with handoffData
  client.send(
    JSON.stringify({
      type: 'prompt',
      voicePrompt: 'Escalate to human engineer',
      lang: 'en-US',
    })
  );
  await collectUntil(received, (items) => items.some((m) => m.type === 'end'), waiter);
  const endMsg = received.find((m) => m.type === 'end');
  assert.ok(endMsg);
  const handoff = JSON.parse(String(endMsg.handoffData)) as Record<string, unknown>;
  assert.equal(handoff.callSid, 'CA_CF_E2E_001');
  assert.equal(handoff.queue, 'sre-oncall-tier2');
  assert.equal(handoff.dtmfVerified, true);
  assert.equal(handoff.bargeInCount, 1);
  assert.deepEqual(handoff.incidentIds, ['INC-1001']);

  client.close();
});

test('CF Worker POST /api/outbound-call validates E.164 (400) and simulates locally (200)', async () => {
  const env = createMockEnv();

  const badRes = await workerDefault.fetch(
    new Request('https://relayops.example.workers.dev/api/outbound-call', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ to: 'INVALID-PHONE' }),
    }),
    env
  );
  assert.equal(badRes.status, 400);

  const okRes = await workerDefault.fetch(
    new Request('https://relayops.example.workers.dev/api/outbound-call', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ to: '+14155550199', reason: 'SEV1 check' }),
    }),
    env
  );
  assert.equal(okRes.status, 200);
  const body = (await okRes.json()) as Record<string, unknown>;
  assert.equal(body.ok, true);
  assert.equal(body.mode, 'simulation');
  assert.equal(body.to, '+14155550199');
  assert.match(String(body.callSid), /^CA_SIM_/);
});
