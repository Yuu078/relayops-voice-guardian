import test from 'node:test';
import assert from 'node:assert/strict';
import { createRelayOpsServer } from '../src/server.ts';
import { computeTwilioSignature } from '../src/twilioSignature.ts';

async function collectUntil<T>(
  queue: T[],
  predicate: (items: T[]) => boolean,
  waiter: { notify: (() => void) | null },
  timeoutMs = 3000
): Promise<T[]> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate(queue)) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new Error(`Timed out waiting for WebSocket frames. Received: ${JSON.stringify(queue)}`);
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, Math.min(remaining, 100));
      waiter.notify = () => {
        clearTimeout(timer);
        resolve();
      };
    });
  }
  return queue;
}

test('HTTP endpoints: /health, /, and /twiml/voice', async (t) => {
  const app = createRelayOpsServer({ dtmfPin: '4289' });
  const info = await app.listen(0, '127.0.0.1');
  t.after(() => app.close());

  const healthRes = await fetch(`${info.url}/health`);
  assert.equal(healthRes.status, 200);
  const health = (await healthRes.json()) as Record<string, unknown>;
  assert.equal(health.status, 'ok');
  assert.equal(health.service, 'relayops-voice-guardian');
  assert.equal(health.mode, 'local-simulation');
  assert.equal(health.servicesCount, 4);

  const uiRes = await fetch(`${info.url}/`);
  assert.equal(uiRes.status, 200);
  const html = await uiRes.text();
  assert.match(html, /RelayOps Voice Guardian/);
  assert.match(html, /\/ws\/conversation-relay/);

  const twimlRes = await fetch(`${info.url}/twiml/voice`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ CallSid: 'CA_TEST_1' }).toString(),
  });
  assert.equal(twimlRes.status, 200);
  assert.match(twimlRes.headers.get('content-type') || '', /xml/);
  const xml = await twimlRes.text();
  assert.match(xml, /<ConversationRelay/);
  assert.match(xml, /dtmfDetection="true"/);
  assert.match(xml, /interruptible="true"/);
  assert.match(xml, /\/ws\/conversation-relay/);
});

test('Twilio X-Twilio-Signature enforcement returns 200 valid and 403 invalid/missing', async (t) => {
  const authToken = 'unit_test_auth_token_12345';
  const app = createRelayOpsServer({ authToken });
  const info = await app.listen(0, '127.0.0.1');
  t.after(() => app.close());

  const url = `${info.url}/twiml/voice`;
  const params = {
    CallSid: 'CA_SIG_999',
    From: '+14155550101',
    To: '+15005550006',
  };
  const body = new URLSearchParams(params).toString();

  const missingRes = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  });
  assert.equal(missingRes.status, 403);

  const badRes = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'X-Twilio-Signature': 'tampered_signature==',
    },
    body,
  });
  assert.equal(badRes.status, 403);

  const validSig = computeTwilioSignature(authToken, url, params);
  const okRes = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'X-Twilio-Signature': validSig,
    },
    body,
  });
  assert.equal(okRes.status, 200);
  const xml = await okRes.text();
  assert.match(xml, /<ConversationRelay/);
});

test('Full live WebSocket ConversationRelay session: ticket, DTMF gate, PIN unlock, barge-in, escalation', async (t) => {
  const app = createRelayOpsServer({ dtmfPin: '4289', streamDelayMs: 0 });
  const info = await app.listen(0, '127.0.0.1');
  t.after(() => app.close());

  const ws = new WebSocket(info.wsUrl);
  const received: Array<Record<string, unknown>> = [];
  const waiter: { notify: (() => void) | null } = { notify: null };

  await new Promise<void>((resolve, reject) => {
    ws.addEventListener('open', () => resolve(), { once: true });
    ws.addEventListener('error', (err) => reject(err), { once: true });
  });

  ws.addEventListener('message', (ev) => {
    const parsed = JSON.parse(String(ev.data)) as Record<string, unknown>;
    received.push(parsed);
    if (waiter.notify) {
      const fn = waiter.notify;
      waiter.notify = null;
      fn();
    }
  });

  // 1. Setup
  ws.send(
    JSON.stringify({
      type: 'setup',
      callSid: 'CA_E2E_001',
      streamSid: 'MZ_E2E_001',
      from: '+14155550123',
      to: '+15005550006',
    })
  );

  // 2. Prompt -> create INC-1001 with streamed text tokens ending in last: true
  ws.send(
    JSON.stringify({
      type: 'prompt',
      voicePrompt: 'Open a SEV1 incident ticket for payments-api',
      lang: 'en-US',
    })
  );

  await collectUntil(
    received,
    (items) => items.some((m) => m.type === 'text' && m.last === true),
    waiter
  );
  const ticketReply = received
    .filter((m) => m.type === 'text')
    .map((m) => String(m.token || ''))
    .join('');
  assert.match(ticketReply, /INC-1001/);
  assert.ok(received.filter((m) => m.type === 'text').length >= 2, 'Expected chunked token streaming');
  received.length = 0;

  // 3. Gated rollback BEFORE DTMF -> refused, payments-api stays degraded
  ws.send(
    JSON.stringify({
      type: 'prompt',
      voicePrompt: 'Rollback payments-api now',
      lang: 'en-US',
    })
  );
  await collectUntil(
    received,
    (items) => items.some((m) => m.type === 'text' && m.last === true),
    waiter
  );
  const gateReply = received
    .filter((m) => m.type === 'text')
    .map((m) => String(m.token || ''))
    .join('');
  assert.match(gateReply, /PIN/i);
  const preServices = (await (await fetch(`${info.url}/api/services`)).json()) as {
    services: Array<{ name: string; status: string }>;
  };
  assert.equal(preServices.services.find((s) => s.name === 'payments-api')?.status, 'degraded');
  received.length = 0;

  // 4. Send 4 DTMF frames: 4, 2, 8, 9 -> unlocks & executes pending rollback on payments-api
  for (const digit of ['4', '2', '8', '9']) {
    ws.send(JSON.stringify({ type: 'dtmf', digit }));
  }
  await collectUntil(
    received,
    (items) => items.some((m) => m.type === 'text' && m.last === true),
    waiter
  );
  const dtmfReply = received
    .filter((m) => m.type === 'text')
    .map((m) => String(m.token || ''))
    .join('');
  assert.match(dtmfReply, /verified/i);
  assert.match(dtmfReply, /mitigating/i);

  const postServices = (await (await fetch(`${info.url}/api/services`)).json()) as {
    services: Array<{ name: string; status: string; currentVersion: string }>;
  };
  const payments = postServices.services.find((s) => s.name === 'payments-api');
  assert.equal(payments?.status, 'mitigating');
  assert.equal(payments?.currentVersion, 'v2.40.9');
  received.length = 0;

  // 5. Barge-in interrupt -> increments bargeInCount === 1
  ws.send(
    JSON.stringify({
      type: 'interrupt',
      utteranceUntilInterrupt: 'PIN verified. Executing rollback',
      durationUntilInterruptMs: 420,
    })
  );
  await new Promise((resolve) => setTimeout(resolve, 60));

  const sessRes = (await (await fetch(`${info.url}/api/sessions`)).json()) as {
    sessions: Array<{ callSid: string; bargeInCount: number; dtmfVerified: boolean }>;
  };
  const current = sessRes.sessions.find((s) => s.callSid === 'CA_E2E_001');
  assert.equal(current?.bargeInCount, 1);
  assert.equal(current?.dtmfVerified, true);

  // 6. Escalate to human engineer -> emits {"type":"end","handoffData":...}
  ws.send(
    JSON.stringify({
      type: 'prompt',
      voicePrompt: 'Escalate to human engineer',
      lang: 'en-US',
    })
  );
  await collectUntil(
    received,
    (items) => items.some((m) => m.type === 'end'),
    waiter
  );
  const endMsg = received.find((m) => m.type === 'end');
  assert.ok(endMsg);
  const handoff = JSON.parse(String(endMsg.handoffData)) as Record<string, unknown>;
  assert.equal(handoff.callSid, 'CA_E2E_001');
  assert.equal(handoff.queue, 'sre-oncall-tier2');
  assert.equal(handoff.dtmfVerified, true);
  assert.equal(handoff.bargeInCount, 1);
  assert.deepEqual(handoff.incidentIds, ['INC-1001']);

  ws.close();
});

test('POST /api/outbound-call rejects malformed numbers (400) and simulates valid E.164 (200)', async (t) => {
  const app = createRelayOpsServer();
  const info = await app.listen(0, '127.0.0.1');
  t.after(() => app.close());

  const badRes = await fetch(`${info.url}/api/outbound-call`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ to: '555-NOT-E164' }),
  });
  assert.equal(badRes.status, 400);

  const okRes = await fetch(`${info.url}/api/outbound-call`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ to: '+14155550199', reason: 'SEV1 check' }),
  });
  assert.equal(okRes.status, 200);
  const data = (await okRes.json()) as Record<string, unknown>;
  assert.equal(data.ok, true);
  assert.equal(data.mode, 'simulation');
  assert.equal(data.to, '+14155550199');
  assert.match(String(data.callSid), /^CA_SIM_/);
});
