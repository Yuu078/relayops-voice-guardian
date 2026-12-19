import assert from 'node:assert/strict';

const rawBase = process.argv[2];
if (!rawBase) {
  console.error('Usage: node scripts/verify-live.mjs https://relayops-voice-guardian.<subdomain>.workers.dev');
  process.exit(1);
}

const baseUrl = rawBase.replace(/\/+$/, '');
const wsUrl = baseUrl.replace(/^https:\/\//, 'wss://').replace(/^http:\/\//, 'ws://') + '/ws/conversation-relay';

async function collectUntil(queue, predicate, waiter, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate(queue)) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new Error(`Timed out waiting for live WebSocket frames. Got: ${JSON.stringify(queue)}`);
    }
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, Math.min(remaining, 120));
      waiter.notify = () => {
        clearTimeout(timer);
        resolve();
      };
    });
  }
  return queue;
}

async function main() {
  console.log(`[verify-live] Target: ${baseUrl}`);

  // 1. Reset demo state so INC-1001 and services start clean
  const resetStart = await fetch(`${baseUrl}/api/demo-reset`, { method: 'POST' });
  assert.equal(resetStart.status, 200, `Expected 200 from /api/demo-reset, got ${resetStart.status}`);

  // 2. GET /health
  const healthRes = await fetch(`${baseUrl}/health`);
  assert.equal(healthRes.status, 200);
  const health = await healthRes.json();
  assert.equal(health.status, 'ok');
  assert.equal(health.runtime, 'cloudflare-worker-do');
  assert.equal(health.servicesCount, 4);
  console.log(`[verify-live] /health OK (${health.mode}, runtime=${health.runtime})`);

  // 3. GET /
  const uiRes = await fetch(`${baseUrl}/`);
  assert.equal(uiRes.status, 200);
  const html = await uiRes.text();
  assert.match(html, /RelayOps Voice Guardian/);
  assert.match(html, /\/ws\/conversation-relay/);
  console.log(`[verify-live] / console HTML OK (${html.length} chars)`);

  // 4. GET & POST /twiml/voice
  for (const method of ['GET', 'POST']) {
    const opts =
      method === 'POST'
        ? {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({ CallSid: 'CA_LIVE_TWIML' }).toString(),
          }
        : { method: 'GET' };
    const twimlRes = await fetch(`${baseUrl}/twiml/voice`, opts);
    assert.equal(twimlRes.status, 200);
    const xml = await twimlRes.text();
    assert.match(xml, /<ConversationRelay/);
    assert.match(xml, /dtmfDetection="true"/);
    assert.match(xml, /interruptible="true"/);
    assert.match(xml, /wss:\/\/.*\/ws\/conversation-relay/);
  }
  console.log('[verify-live] GET|POST /twiml/voice OK');

  // 5. Full live WebSocket ConversationRelay session
  const ws = new WebSocket(wsUrl);
  const received = [];
  const waiter = { notify: null };

  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('WebSocket open timeout')), 8000);
    ws.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
    ws.addEventListener('error', (err) => { clearTimeout(timer); reject(err); }, { once: true });
  });

  ws.addEventListener('message', (ev) => {
    received.push(JSON.parse(String(ev.data)));
    if (waiter.notify) {
      const fn = waiter.notify;
      waiter.notify = null;
      fn();
    }
  });

  ws.send(JSON.stringify({
    type: 'setup',
    callSid: 'CA_LIVE_E2E_001',
    streamSid: 'MZ_LIVE_E2E_001',
    from: '+14155550123',
    to: '+15005550006',
  }));

  // Open incident INC-1001
  ws.send(JSON.stringify({
    type: 'prompt',
    voicePrompt: 'Open a SEV1 incident ticket for payments-api',
    lang: 'en-US',
  }));
  await collectUntil(received, (items) => items.some((m) => m.type === 'text' && m.last === true), waiter);
  const ticketText = received.filter((m) => m.type === 'text').map((m) => m.token || '').join('');
  assert.match(ticketText, /INC-1001/);
  received.length = 0;

  // Attempt rollback pre-DTMF -> refused
  ws.send(JSON.stringify({
    type: 'prompt',
    voicePrompt: 'Rollback payments-api now',
    lang: 'en-US',
  }));
  await collectUntil(received, (items) => items.some((m) => m.type === 'text' && m.last === true), waiter);
  const gateText = received.filter((m) => m.type === 'text').map((m) => m.token || '').join('');
  assert.match(gateText, /PIN/i);
  const preSvc = await (await fetch(`${baseUrl}/api/services`)).json();
  assert.equal(preSvc.services.find((s) => s.name === 'payments-api')?.status, 'degraded');
  received.length = 0;

  // Unlock via DTMF 4-2-8-9 -> mitigating
  for (const digit of ['4', '2', '8', '9']) {
    ws.send(JSON.stringify({ type: 'dtmf', digit }));
  }
  await collectUntil(received, (items) => items.some((m) => m.type === 'text' && m.last === true), waiter);
  const dtmfText = received.filter((m) => m.type === 'text').map((m) => m.token || '').join('');
  assert.match(dtmfText, /verified/i);
  assert.match(dtmfText, /mitigating/i);
  const postSvc = await (await fetch(`${baseUrl}/api/services`)).json();
  const payments = postSvc.services.find((s) => s.name === 'payments-api');
  assert.equal(payments?.status, 'mitigating');
  assert.equal(payments?.currentVersion, 'v2.40.9');
  received.length = 0;

  // Barge-in interrupt
  ws.send(JSON.stringify({ type: 'interrupt', utteranceUntilInterrupt: 'PIN verified' }));
  await new Promise((resolve) => setTimeout(resolve, 250));
  const sessRes = await (await fetch(`${baseUrl}/api/sessions`)).json();
  const sess = sessRes.sessions.find((s) => s.callSid === 'CA_LIVE_E2E_001');
  assert.equal(sess?.bargeInCount, 1);
  assert.equal(sess?.dtmfVerified, true);

  // Escalate -> end + handoffData
  ws.send(JSON.stringify({
    type: 'prompt',
    voicePrompt: 'Escalate to human engineer',
    lang: 'en-US',
  }));
  await collectUntil(received, (items) => items.some((m) => m.type === 'end'), waiter);
  const endMsg = received.find((m) => m.type === 'end');
  assert.ok(endMsg);
  const handoff = JSON.parse(String(endMsg.handoffData));
  assert.equal(handoff.callSid, 'CA_LIVE_E2E_001');
  assert.equal(handoff.queue, 'sre-oncall-tier2');
  assert.equal(handoff.dtmfVerified, true);
  assert.equal(handoff.bargeInCount, 1);
  assert.deepEqual(handoff.incidentIds, ['INC-1001']);
  ws.close();
  console.log('[verify-live] Live WSS ConversationRelay E2E OK (INC-1001, DTMF gate, PIN 4289, mitigating, barge-in, handoffData)');

  // 6. Clean reset for demo/judges
  const resetEnd = await fetch(`${baseUrl}/api/demo-reset`, { method: 'POST' });
  assert.equal(resetEnd.status, 200);
  console.log('[verify-live] ALL LIVE CHECKS PASSED & STATE RESET CLEAN');
}

main().catch((err) => {
  console.error('[verify-live] FAILED:', err);
  process.exit(1);
});
