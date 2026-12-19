export type ServiceHealth = 'healthy' | 'degraded' | 'mitigating' | 'outage';

export interface ServiceRecord {
  name: string;
  displayName: string;
  status: ServiceHealth;
  latencyMs: number;
  errorRatePct: number;
  currentVersion: string;
  rollbackVersion: string;
  lastUpdated: string;
  lastAction?: string;
}

export interface IncidentTicket {
  id: string;
  serviceName: string;
  severity: 'SEV1' | 'SEV2' | 'SEV3';
  summary: string;
  status: 'open' | 'mitigating' | 'escalated' | 'resolved';
  callSid: string;
  createdAt: string;
  updatedAt: string;
}

export interface ToolCallLog {
  id: string;
  tool: 'lookup_service_status' | 'create_incident_ticket' | 'execute_mitigation' | 'escalate_to_human';
  args: Record<string, unknown>;
  result: Record<string, unknown>;
  authorized: boolean;
  timestamp: string;
}

export interface TranscriptEntry {
  role: 'caller' | 'agent' | 'system' | 'dtmf';
  text: string;
  timestamp: string;
  interrupted?: boolean;
}

export interface PendingMitigation {
  serviceName: string;
  action: 'rollback' | 'restart' | 'failover';
  requestedAt: string;
}

export interface VoiceSession {
  callSid: string;
  streamSid: string;
  from: string;
  to: string;
  status: 'active' | 'escalated' | 'ended';
  startedAt: string;
  endedAt?: string;
  dtmfBuffer: string;
  dtmfVerified: boolean;
  dtmfAttempts: number;
  bargeInCount: number;
  lastInterruptedUtterance?: string;
  activeStreamId: number;
  pendingMitigation: PendingMitigation | null;
  transcript: TranscriptEntry[];
  toolCalls: ToolCallLog[];
  handoffData?: Record<string, unknown>;
  customParameters: Record<string, string>;
}

export interface RelayOutboundMessage {
  type: 'text' | 'end';
  token?: string;
  last?: boolean;
  handoffData?: string;
}

export interface TriageEngineOptions {
  dtmfPin?: string;
  maxDtmfAttempts?: number;
  openAiApiKey?: string;
  geminiApiKey?: string;
  llmTimeoutMs?: number;
  onEvent?: (eventType: string, payload: unknown) => void;
}

export type OutboundSender = (msg: RelayOutboundMessage) => void;

const SERVICE_ALIASES: Array<{ match: RegExp; canonical: string }> = [
  { match: /\b(payments?|billing|stripe|charge|pay)\b/i, canonical: 'payments-api' },
  { match: /\b(auth|login|sso|oauth|identity|token)\b/i, canonical: 'auth-gateway' },
  { match: /\b(checkout|cart|worker|queue|orders?)\b/i, canonical: 'checkout-worker' },
  { match: /\b(db|database|postgres|primary|sql)\b/i, canonical: 'db-primary' },
];

function nowIso(): string {
  return new Date().toISOString();
}

function splitIntoVoiceTokens(text: string): string[] {
  const words = text.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [''];
  const chunks: string[] = [];
  const chunkSize = 4;
  for (let i = 0; i < words.length; i += chunkSize) {
    const slice = words.slice(i, i + chunkSize).join(' ');
    const isLast = i + chunkSize >= words.length;
    chunks.push(isLast ? slice : slice + ' ');
  }
  return chunks;
}

function detectServiceName(text: string): string | null {
  for (const entry of SERVICE_ALIASES) {
    if (entry.match.test(text)) {
      return entry.canonical;
    }
  }
  if (/payments-api/i.test(text)) return 'payments-api';
  if (/auth-gateway/i.test(text)) return 'auth-gateway';
  if (/checkout-worker/i.test(text)) return 'checkout-worker';
  if (/db-primary/i.test(text)) return 'db-primary';
  return null;
}

function detectMitigationAction(text: string): 'rollback' | 'restart' | 'failover' {
  if (/\b(failover|switchover|promote)\b/i.test(text)) return 'failover';
  if (/\b(restart|reboot|cycle|bounce)\b/i.test(text)) return 'restart';
  return 'rollback';
}

function readEnv(key: string): string | undefined {
  if (typeof process !== 'undefined' && process && process.env) {
    return process.env[key];
  }
  return undefined;
}

export class TriageEngine {
  private readonly dtmfPin: string;
  private readonly maxDtmfAttempts: number;
  private readonly openAiApiKey: string;
  private readonly geminiApiKey: string;
  private readonly llmTimeoutMs: number;
  private readonly onEvent?: (eventType: string, payload: unknown) => void;
  private readonly services: Map<string, ServiceRecord>;
  private readonly incidents: IncidentTicket[];
  private readonly sessions: Map<string, VoiceSession>;
  private incidentSeq: number;
  private toolSeq: number;
  private totalBargeIns: number;

  constructor(options: TriageEngineOptions = {}) {
    this.dtmfPin = options.dtmfPin || readEnv('RELAYOPS_DTMF_PIN') || '4289';
    this.maxDtmfAttempts = options.maxDtmfAttempts ?? 3;
    this.openAiApiKey = options.openAiApiKey ?? readEnv('OPENAI_API_KEY') ?? '';
    this.geminiApiKey = options.geminiApiKey ?? readEnv('GEMINI_API_KEY') ?? '';
    this.llmTimeoutMs = options.llmTimeoutMs ?? 4500;
    this.onEvent = options.onEvent;
    this.services = new Map();
    this.incidents = [];
    this.sessions = new Map();
    this.incidentSeq = 1001;
    this.toolSeq = 1;
    this.totalBargeIns = 0;

    this.seedServices();
  }

  private seedServices(): void {
    const ts = nowIso();
    const initial: ServiceRecord[] = [
      {
        name: 'payments-api',
        displayName: 'Payments API',
        status: 'degraded',
        latencyMs: 1840,
        errorRatePct: 14.2,
        currentVersion: 'v2.41.3',
        rollbackVersion: 'v2.40.9',
        lastUpdated: ts,
      },
      {
        name: 'auth-gateway',
        displayName: 'Auth Gateway',
        status: 'healthy',
        latencyMs: 42,
        errorRatePct: 0.08,
        currentVersion: 'v3.12.0',
        rollbackVersion: 'v3.11.4',
        lastUpdated: ts,
      },
      {
        name: 'checkout-worker',
        displayName: 'Checkout Worker',
        status: 'degraded',
        latencyMs: 960,
        errorRatePct: 6.5,
        currentVersion: 'v1.18.2',
        rollbackVersion: 'v1.17.8',
        lastUpdated: ts,
      },
      {
        name: 'db-primary',
        displayName: 'Primary Database',
        status: 'healthy',
        latencyMs: 9,
        errorRatePct: 0.01,
        currentVersion: 'pg16.4',
        rollbackVersion: 'pg16.3',
        lastUpdated: ts,
      },
    ];
    for (const svc of initial) {
      this.services.set(svc.name, svc);
    }
  }

  resetDemoState(): Record<string, unknown> {
    this.services.clear();
    this.incidents.length = 0;
    this.sessions.clear();
    this.incidentSeq = 1001;
    this.toolSeq = 1;
    this.totalBargeIns = 0;
    this.seedServices();
    const summary = this.getTelemetrySummary();
    this.emit('snapshot', summary);
    return summary;
  }

  getLlmProvider(): 'openai' | 'gemini' | 'deterministic' {
    if (this.openAiApiKey) return 'openai';
    if (this.geminiApiKey) return 'gemini';
    return 'deterministic';
  }

  listServices(): ServiceRecord[] {
    return Array.from(this.services.values()).map((s) => ({ ...s }));
  }

  listIncidents(): IncidentTicket[] {
    return this.incidents.map((i) => ({ ...i }));
  }

  listSessions(): VoiceSession[] {
    return Array.from(this.sessions.values()).map((s) => ({
      ...s,
      dtmfBuffer: s.dtmfBuffer ? '*'.repeat(s.dtmfBuffer.length) : '',
      transcript: s.transcript.slice(-40),
      toolCalls: s.toolCalls.slice(-30),
    }));
  }

  getTelemetrySummary(): Record<string, unknown> {
    const all = Array.from(this.sessions.values());
    return {
      activeCalls: all.filter((s) => s.status === 'active').length,
      totalCalls: all.length,
      dtmfVerifiedSessions: all.filter((s) => s.dtmfVerified).length,
      totalBargeIns: this.totalBargeIns,
      openIncidents: this.incidents.filter((i) => i.status !== 'resolved').length,
      degradedServices: Array.from(this.services.values()).filter(
        (s) => s.status === 'degraded' || s.status === 'outage'
      ).length,
      llmProvider: this.getLlmProvider(),
      services: this.listServices(),
      incidents: this.listIncidents(),
      sessions: this.listSessions(),
      timestamp: nowIso(),
    };
  }

  private emit(eventType: string, payload: unknown): void {
    if (this.onEvent) {
      this.onEvent(eventType, payload);
    }
  }

  private recordToolCall(
    session: VoiceSession,
    tool: ToolCallLog['tool'],
    args: Record<string, unknown>,
    result: Record<string, unknown>,
    authorized: boolean
  ): ToolCallLog {
    const entry: ToolCallLog = {
      id: `TOOL-${this.toolSeq}`,
      tool,
      args,
      result,
      authorized,
      timestamp: nowIso(),
    };
    this.toolSeq += 1;
    session.toolCalls.push(entry);
    this.emit('tool_call', { callSid: session.callSid, entry });
    return entry;
  }

  createSession(callSid?: string): VoiceSession {
    const sid = callSid || `CA_LOCAL_${Date.now()}`;
    const session: VoiceSession = {
      callSid: sid,
      streamSid: `MZ_${sid}`,
      from: 'unknown',
      to: 'unknown',
      status: 'active',
      startedAt: nowIso(),
      dtmfBuffer: '',
      dtmfVerified: false,
      dtmfAttempts: 0,
      bargeInCount: 0,
      activeStreamId: 0,
      pendingMitigation: null,
      transcript: [],
      toolCalls: [],
      customParameters: {},
    };
    this.sessions.set(sid, session);
    return session;
  }

  markSessionEnded(session: VoiceSession): void {
    if (session.status === 'active') {
      session.status = 'ended';
      session.endedAt = nowIso();
      this.emit('session_ended', { callSid: session.callSid, summary: this.getTelemetrySummary() });
    }
  }

  lookupServiceStatus(session: VoiceSession, serviceName?: string | null): Record<string, unknown> {
    if (serviceName) {
      const svc = this.services.get(serviceName);
      const res = svc
        ? { found: true, service: { ...svc } }
        : { found: false, availableServices: Array.from(this.services.keys()) };
      this.recordToolCall(session, 'lookup_service_status', { serviceName }, res, true);
      return res;
    }
    const all = this.listServices();
    const res = {
      found: true,
      services: all,
      degraded: all.filter((s) => s.status === 'degraded' || s.status === 'outage').map((s) => s.name),
    };
    this.recordToolCall(session, 'lookup_service_status', { serviceName: 'all' }, res, true);
    return res;
  }

  createIncidentTicket(
    session: VoiceSession,
    serviceName: string,
    severity: IncidentTicket['severity'],
    summary: string
  ): IncidentTicket {
    const ts = nowIso();
    const id = `INC-${this.incidentSeq}`;
    this.incidentSeq += 1;
    const ticket: IncidentTicket = {
      id,
      serviceName,
      severity,
      summary,
      status: 'open',
      callSid: session.callSid,
      createdAt: ts,
      updatedAt: ts,
    };
    this.incidents.push(ticket);
    this.recordToolCall(
      session,
      'create_incident_ticket',
      { serviceName, severity, summary },
      { ticketId: id, status: ticket.status },
      true
    );
    this.emit('incident_created', { ticket, summary: this.getTelemetrySummary() });
    return ticket;
  }

  executeMitigation(
    session: VoiceSession,
    serviceName: string,
    action: 'rollback' | 'restart' | 'failover'
  ): { ok: boolean; reason?: string; service?: ServiceRecord } {
    if (!session.dtmfVerified) {
      session.pendingMitigation = {
        serviceName,
        action,
        requestedAt: nowIso(),
      };
      const result = {
        ok: false,
        reason: 'dtmf_pin_required',
        serviceName,
        action,
        message: 'Four-digit ops PIN required via keypad before executing mitigation.',
      };
      this.recordToolCall(session, 'execute_mitigation', { serviceName, action }, result, false);
      return { ok: false, reason: 'dtmf_pin_required' };
    }

    const svc = this.services.get(serviceName);
    if (!svc) {
      const result = { ok: false, reason: 'service_not_found', serviceName };
      this.recordToolCall(session, 'execute_mitigation', { serviceName, action }, result, true);
      return { ok: false, reason: 'service_not_found' };
    }

    const ts = nowIso();
    svc.status = 'mitigating';
    svc.latencyMs = Math.max(48, Math.round(svc.latencyMs * 0.22));
    svc.errorRatePct = Number(Math.max(0.4, svc.errorRatePct * 0.1).toFixed(2));
    if (action === 'rollback') {
      svc.lastAction = `Rollback initiated from ${svc.currentVersion} to ${svc.rollbackVersion}`;
      svc.currentVersion = svc.rollbackVersion;
    } else if (action === 'restart') {
      svc.lastAction = `Rolling restart initiated on ${svc.name}`;
    } else {
      svc.lastAction = `Regional failover initiated on ${svc.name}`;
    }
    svc.lastUpdated = ts;
    session.pendingMitigation = null;

    for (const inc of this.incidents) {
      if (inc.serviceName === serviceName && inc.status === 'open') {
        inc.status = 'mitigating';
        inc.updatedAt = ts;
      }
    }

    const result = {
      ok: true,
      serviceName: svc.name,
      action,
      newStatus: svc.status,
      activeVersion: svc.currentVersion,
      latencyMs: svc.latencyMs,
      errorRatePct: svc.errorRatePct,
      lastAction: svc.lastAction,
    };
    this.recordToolCall(session, 'execute_mitigation', { serviceName, action }, result, true);
    this.emit('service_updated', { service: { ...svc }, summary: this.getTelemetrySummary() });
    return { ok: true, service: { ...svc } };
  }

  escalateToHuman(session: VoiceSession, reason: string): Record<string, unknown> {
    const relatedIncidents = this.incidents.filter((i) => i.callSid === session.callSid);
    for (const inc of relatedIncidents) {
      inc.status = 'escalated';
      inc.updatedAt = nowIso();
    }
    const handoffData = {
      reason,
      callSid: session.callSid,
      queue: 'sre-oncall-tier2',
      dtmfVerified: session.dtmfVerified,
      bargeInCount: session.bargeInCount,
      incidentIds: relatedIncidents.map((i) => i.id),
      degradedServices: Array.from(this.services.values())
        .filter((s) => s.status === 'degraded' || s.status === 'outage')
        .map((s) => s.name),
      escalatedAt: nowIso(),
    };
    session.status = 'escalated';
    session.endedAt = nowIso();
    session.handoffData = handoffData;
    this.recordToolCall(session, 'escalate_to_human', { reason }, handoffData, true);
    this.emit('session_escalated', { callSid: session.callSid, handoffData, summary: this.getTelemetrySummary() });
    return handoffData;
  }

  private async tryOptionalLlmPolish(userPrompt: string, fallbackReply: string): Promise<string> {
    const systemPrompt =
      'You are RelayOps Voice Guardian, a concise phone-based SRE incident agent. ' +
      'Rewrite the provided factual operational reply in 1-2 natural spoken sentences without altering IDs, statuses, or security gates.';

    if (this.openAiApiKey) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), this.llmTimeoutMs);
      try {
        const res = await fetch('https://api.openai.com/v1/chat/completions', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${this.openAiApiKey}`,
          },
          body: JSON.stringify({
            model: 'gpt-4o-mini',
            temperature: 0.2,
            max_tokens: 110,
            messages: [
              { role: 'system', content: systemPrompt },
              {
                role: 'user',
                content: `Caller said: "${userPrompt}"\nFactual response to speak: "${fallbackReply}"`,
              },
            ],
          }),
          signal: ctrl.signal,
        });
        if (res.ok) {
          const data = (await res.json()) as {
            choices?: Array<{ message?: { content?: string } }>;
          };
          const text = data.choices?.[0]?.message?.content?.trim();
          if (text) return text;
        }
      } catch {
        // Deterministic failover when network/key/timeout fails.
      } finally {
        clearTimeout(timer);
      }
    }

    if (this.geminiApiKey) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), this.llmTimeoutMs);
      try {
        const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=${encodeURIComponent(
          this.geminiApiKey
        )}`;
        const res = await fetch(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [
              {
                parts: [
                  {
                    text: `${systemPrompt}\nCaller said: "${userPrompt}"\nFactual response to speak: "${fallbackReply}"`,
                  },
                ],
              },
            ],
            generationConfig: { maxOutputTokens: 110, temperature: 0.2 },
          }),
          signal: ctrl.signal,
        });
        if (res.ok) {
          const data = (await res.json()) as {
            candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
          };
          const text = data.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
          if (text) return text;
        }
      } catch {
        // Deterministic failover when network/key/timeout fails.
      } finally {
        clearTimeout(timer);
      }
    }

    return fallbackReply;
  }

  private async streamVoiceReply(
    session: VoiceSession,
    text: string,
    send: OutboundSender,
    delayMs = 0,
    ignoreEscalated = false
  ): Promise<void> {
    session.activeStreamId += 1;
    const streamId = session.activeStreamId;
    session.transcript.push({ role: 'agent', text, timestamp: nowIso() });
    this.emit('transcript', { callSid: session.callSid, role: 'agent', text });

    const tokens = splitIntoVoiceTokens(text);
    for (let i = 0; i < tokens.length; i += 1) {
      if (session.activeStreamId !== streamId || (!ignoreEscalated && session.status !== 'active')) {
        return;
      }
      const isLast = i === tokens.length - 1;
      send({
        type: 'text',
        token: tokens[i],
        last: isLast,
      });
      if (delayMs > 0 && !isLast) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }
  }

  async handleRelayMessage(
    session: VoiceSession,
    raw: Record<string, unknown>,
    send: OutboundSender,
    streamDelayMs = 0
  ): Promise<VoiceSession> {
    const type = String(raw.type || '').toLowerCase();

    if (type === 'setup') {
      const incomingSid = typeof raw.callSid === 'string' && raw.callSid.trim() ? raw.callSid.trim() : session.callSid;
      if (incomingSid !== session.callSid) {
        this.sessions.delete(session.callSid);
        session.callSid = incomingSid;
        this.sessions.set(incomingSid, session);
      }
      if (typeof raw.streamSid === 'string') session.streamSid = raw.streamSid;
      if (typeof raw.from === 'string') session.from = raw.from;
      if (typeof raw.to === 'string') session.to = raw.to;
      if (raw.customParameters && typeof raw.customParameters === 'object') {
        const params: Record<string, string> = {};
        for (const [k, v] of Object.entries(raw.customParameters as Record<string, unknown>)) {
          params[k] = String(v);
        }
        session.customParameters = params;
      }
      session.transcript.push({
        role: 'system',
        text: `ConversationRelay setup completed for ${session.callSid}`,
        timestamp: nowIso(),
      });
      this.emit('session_started', { callSid: session.callSid, summary: this.getTelemetrySummary() });
      return session;
    }

    if (type === 'interrupt') {
      const partial =
        typeof raw.utteranceUntilInterrupt === 'string' ? raw.utteranceUntilInterrupt : '';
      session.activeStreamId += 1;
      session.bargeInCount += 1;
      this.totalBargeIns += 1;
      session.lastInterruptedUtterance = partial;
      session.transcript.push({
        role: 'system',
        text: partial ? `Barge-in interrupt after: "${partial}"` : 'Caller barge-in interrupt detected',
        timestamp: nowIso(),
        interrupted: true,
      });
      this.emit('barge_in', {
        callSid: session.callSid,
        bargeInCount: session.bargeInCount,
        totalBargeIns: this.totalBargeIns,
        utteranceUntilInterrupt: partial,
        summary: this.getTelemetrySummary(),
      });
      return session;
    }

    if (type === 'error') {
      const desc = typeof raw.description === 'string' ? raw.description : 'Unknown ConversationRelay error';
      session.transcript.push({ role: 'system', text: `Relay error: ${desc}`, timestamp: nowIso() });
      this.emit('relay_error', { callSid: session.callSid, description: desc });
      return session;
    }

    if (type === 'dtmf') {
      const digit = typeof raw.digit === 'string' ? raw.digit.trim() : '';
      session.transcript.push({ role: 'dtmf', text: `DTMF key: ${digit || '?'}`, timestamp: nowIso() });

      if (digit === '*') {
        session.dtmfBuffer = '';
        await this.streamVoiceReply(session, 'PIN buffer cleared. Please enter your four-digit ops PIN.', send, streamDelayMs);
        return session;
      }

      if (/^[0-9]$/.test(digit)) {
        session.dtmfBuffer += digit;
      }

      this.emit('dtmf_digit', {
        callSid: session.callSid,
        bufferLength: session.dtmfBuffer.length,
        verified: session.dtmfVerified,
      });

      const submittedEarly = digit === '#' && session.dtmfBuffer.length > 0;
      if (session.dtmfBuffer.length >= this.dtmfPin.length || submittedEarly) {
        const entered = session.dtmfBuffer;
        session.dtmfBuffer = '';

        if (entered === this.dtmfPin) {
          session.dtmfVerified = true;
          session.dtmfAttempts = 0;
          this.emit('dtmf_verified', { callSid: session.callSid, summary: this.getTelemetrySummary() });

          if (session.pendingMitigation) {
            const pending = session.pendingMitigation;
            const res = this.executeMitigation(session, pending.serviceName, pending.action);
            if (res.ok && res.service) {
              const reply =
                `PIN verified. Executing ${pending.action} on ${res.service.displayName}. ` +
                `Status is now ${res.service.status} on ${res.service.currentVersion} with latency down to ${res.service.latencyMs} milliseconds.`;
              await this.streamVoiceReply(session, reply, send, streamDelayMs);
            } else {
              await this.streamVoiceReply(
                session,
                `PIN verified, but mitigation on ${pending.serviceName} could not complete.`,
                send,
                streamDelayMs
              );
            }
          } else {
            await this.streamVoiceReply(
              session,
              'PIN verified. Privileged mitigation controls are now unlocked for this call.',
              send,
              streamDelayMs
            );
          }
        } else {
          session.dtmfAttempts += 1;
          const remaining = Math.max(0, this.maxDtmfAttempts - session.dtmfAttempts);
          const reply =
            remaining > 0
              ? `Invalid PIN. ${remaining} attempt${remaining === 1 ? '' : 's'} remaining. Please re-enter your four-digit ops PIN.`
              : 'Invalid PIN and maximum verification attempts reached. Mitigation remains locked. Say escalate to reach the on-call engineer.';
          await this.streamVoiceReply(session, reply, send, streamDelayMs);
        }
      }
      return session;
    }

    if (type === 'prompt') {
      const prompt = typeof raw.voicePrompt === 'string' ? raw.voicePrompt.trim() : '';
      session.transcript.push({ role: 'caller', text: prompt, timestamp: nowIso() });
      this.emit('transcript', { callSid: session.callSid, role: 'caller', text: prompt });

      if (!prompt) {
        await this.streamVoiceReply(
          session,
          'I did not catch that. Ask for service status, open an incident ticket, request a rollback, or say escalate to human engineer.',
          send,
          streamDelayMs
        );
        return session;
      }

      const low = prompt.toLowerCase();
      const targetService = detectServiceName(prompt);

      if (/\b(escalat\w*|human|engineer|on-call|oncall|transfer|handoff|operator)\b/.test(low)) {
        const handoffData = this.escalateToHuman(session, prompt);
        const reply =
          `Escalating now to the tier-two SRE on-call queue with ${
            (handoffData.incidentIds as string[]).length > 0
              ? `ticket ${(handoffData.incidentIds as string[]).join(', ')}`
              : 'your full session transcript'
          }. Transferring call.`;
        await this.streamVoiceReply(session, reply, send, streamDelayMs, true);
        send({ type: 'end', handoffData: JSON.stringify(handoffData) });
        return session;
      }

      if (/\b(rollback|roll back|revert|restart|reboot|failover|mitigat\w*)\b/.test(low)) {
        const svcName = targetService || 'payments-api';
        const action = detectMitigationAction(prompt);
        const outcome = this.executeMitigation(session, svcName, action);
        if (!outcome.ok && outcome.reason === 'dtmf_pin_required') {
          const fallback =
            `Mitigation is gated. Before I run ${action} on ${svcName}, please enter your four-digit ops PIN on your keypad.`;
          const reply = await this.tryOptionalLlmPolish(prompt, fallback);
          await this.streamVoiceReply(session, reply, send, streamDelayMs);
          return session;
        }
        if (outcome.ok && outcome.service) {
          const fallback =
            `${action} executed on ${outcome.service.displayName}. Status is now ${outcome.service.status} ` +
            `on version ${outcome.service.currentVersion} with error rate ${outcome.service.errorRatePct} percent.`;
          const reply = await this.tryOptionalLlmPolish(prompt, fallback);
          await this.streamVoiceReply(session, reply, send, streamDelayMs);
          return session;
        }
        await this.streamVoiceReply(session, `Service ${svcName} was not found in the registry.`, send, streamDelayMs);
        return session;
      }

      if (/\b(incident|ticket|open|create|log|page|alert|file)\b/.test(low)) {
        const svcName = targetService || 'payments-api';
        const sev: IncidentTicket['severity'] = /\b(sev\s*1|critical|outage|p0|p1)\b/.test(low)
          ? 'SEV1'
          : /\b(sev\s*3|low|minor)\b/.test(low)
            ? 'SEV3'
            : 'SEV2';
        const ticket = this.createIncidentTicket(session, svcName, sev, prompt);
        const fallback =
          `Created ${sev} incident ticket ${ticket.id} for ${svcName}. ` +
          `Ask me to rollback ${svcName} when you are ready to verify with your ops PIN.`;
        const reply = await this.tryOptionalLlmPolish(prompt, fallback);
        await this.streamVoiceReply(session, reply, send, streamDelayMs);
        return session;
      }

      if (/\b(status|health|check|report|latency|error|down|degraded|services?|payments?|auth|checkout|db|database)\b/.test(low)) {
        const lookup = this.lookupServiceStatus(session, targetService);
        let fallback: string;
        if (targetService && lookup.found) {
          const svc = lookup.service as ServiceRecord;
          fallback =
            `${svc.displayName} is currently ${svc.status} on ${svc.currentVersion} ` +
            `with ${svc.latencyMs} millisecond latency and ${svc.errorRatePct} percent error rate.`;
        } else {
          const degraded = (lookup.degraded as string[]) || [];
          fallback =
            degraded.length > 0
              ? `Two or more services need attention: currently degraded are ${degraded.join(' and ')}. Auth gateway and primary database are healthy.`
              : 'All four monitored production services are healthy or mitigating.';
        }
        const reply = await this.tryOptionalLlmPolish(prompt, fallback);
        await this.streamVoiceReply(session, reply, send, streamDelayMs);
        return session;
      }

      const fallback =
        'I am RelayOps Voice Guardian. You can ask for service status, open an incident ticket, request a DTMF-gated rollback, or escalate to a human engineer.';
      const reply = await this.tryOptionalLlmPolish(prompt, fallback);
      await this.streamVoiceReply(session, reply, send, streamDelayMs);
      return session;
    }

    return session;
  }
}
