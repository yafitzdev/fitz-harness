import type { FastifyInstance } from "fastify";
import { RouteNotFoundError, type InferenceScheduler } from "@fitz/inference-core";
import { parseChatCompletionRequest, PROTOCOL_VERSION, type AgentRunCheckpoint, type AgentRunRecord, type AgentRunRequest, type TranscriptEntryRecord } from "@fitz/protocol";
import { SecurityPolicyError, type AuthenticatedPrincipal, type SecurityService } from "@fitz/security";
import type { ArtifactRepository, SqliteStore } from "@fitz/storage";
import type { ContextManager, TranscriptMessageHydrator } from "@fitz/context";
import { AgentCoordinatorClosedError, AgentQueueCapacityError, type AgentRunCoordinator } from "./agent-runs.js";
import { prepareAttachment } from "./attachment-content.js";
import { startSseHeartbeat } from "./stream-response.js";
import type { ExecutionIntentManager } from "./execution-intents.js";

export interface RegisterAgentRoutesOptions {
  app: FastifyInstance;
  store: SqliteStore;
  agentRuns: AgentRunCoordinator;
  scheduler: InferenceScheduler;
  context: ContextManager;
  artifacts: ArtifactRepository;
  executionIntents?: ExecutionIntentManager;
  principals: WeakMap<object, AuthenticatedPrincipal>;
  security?: SecurityService;
  contextTokensForRequest(request: AgentRunRequest, ownerUserId?: string): number;
}

export interface HostRestartRecoveryOptions {
  store: SqliteStore;
  agentRuns: AgentRunCoordinator;
  context: ContextManager;
  security?: SecurityService;
  contextTokensForRequest(request: AgentRunRequest, ownerUserId?: string): number;
  onSkip?: (run: AgentRunRecord, reason: string) => void;
  onError?: (run: AgentRunRecord, error: unknown) => void;
}

export interface HostRestartRecoveryResult {
  resumed: number;
  skipped: number;
  failed: number;
}

/** Owns durable agent-run creation, queue visibility, steering, cancellation,
 * replay, and live SSE delivery. */
export function registerAgentRoutes(options: RegisterAgentRoutesOptions): void {
  const { app, store, agentRuns, scheduler, context, artifacts, principals, security, contextTokensForRequest, executionIntents } = options;

  app.post("/api/v1/agent/runs", async (request, reply) => {
    try {
      let body = parseAgentRunRequest(request.body);
      if (body.browserContext && !isLoopbackAddress(request.ip)) throw new TypeError("browserContext is available only to the local desktop");
      const source = requireRecord(request.body);
      const persistedMessageId = source.persistedMessageId === undefined
        ? undefined
        : requireString(source.persistedMessageId, "persistedMessageId");
      const principal = principals.get(request);
      const existing = body.clientRequestId ? store.agentRunForClientRequest(body.clientRequestId) : undefined;
      if (existing) {
        if (!canAccessOwner(principal, existing.ownerUserId)) return reply.code(409).send({ error: "Request identity is already in use" });
        if (body.clientRetryCount) agentRuns.recordClientRetry(existing.id, body.clientRetryCount);
        return reply.code(200).send({ protocolVersion: PROTOCOL_VERSION, data: existing, idempotentReplay: true });
      }
      const session = body.sessionId ? store.getSession(body.sessionId) : undefined;
      if (body.sessionId) {
        if (!session) return reply.code(404).send({ error: "Session not found" });
        if (!canAccessOwner(principal, session.ownerUserId)) return reply.code(403).send({ error: "Session access denied" });
      }
      // A completed native image job is the active visual result until the
      // next conversation turn consumes it. Feed that first follow-up through
      // the ordinary attachment pipeline so it is model-visible, durable, and
      // replayable without screenshot side channels or pronoun heuristics.
      if (!persistedMessageId) body = attachRecentImageResult(body, store);
      if (principal && !security?.authorizeRoute(principal, body.model)) {
        return reply.code(403).send({ error: "Route access denied" });
      }
      // Check for a live reply first: its own transcript entries count as newer
      // activity, and that refusal would wrongly abandon the saved send.
      if (persistedMessageId && body.sessionId) {
        const active = activeSessionRun(store, body.sessionId);
        if (active) throw new ActiveSessionRunError(active.id);
      }
      const persistedMessage = persistedMessageId ? requirePersistedUserMessage(persistedMessageId, body, store) : undefined;
      if (persistedMessage) {
        requireNoActiveReplacementRun(store, persistedMessage);
        if (body.clientRequestId) store.upsertTranscriptEntry({ ...persistedMessage, content: { ...persistedMessage.content, runRequest: {
          model: body.model, effort: body.effort, max_tokens: body.maxTokens, temperature: body.temperature,
          accessMode: body.accessMode, sessionId: body.sessionId, clientRequestId: body.clientRequestId,
          persistedMessageId: persistedMessage.id, messages: body.messages,
        } } });
      }
      const transcriptAttachments = attachmentRecords(body, store);
      const hydratedMessages = await hydrateAttachments(body, store, artifacts);
      if (principal) {
        const promptChars = hydratedMessages.reduce((total, message) => total + contentTextLength(message.content), 0);
        security?.enforceQuota(principal, promptChars, body.maxTokens ?? principal.quota.maxOutputTokens, agentRuns.queue(principal.user.id).length);
      }
      const executionIntentId = body.executionIntentId;
      // Adopt synchronously so no other job can claim the declaration, but never
      // hold this request open while the model loads or a media job drains the
      // GPU lane: the desktop gives up after its API deadline while the host
      // would still create the run. The queued job waits for the reservation.
      const pendingReservation = executionIntentId && executionIntents
        ? executionIntents.adopt(executionIntentId, body.model, undefined, principal?.user.id).catch(() => undefined)
        : undefined;
      const executionRouteId = body.model;
      // Saved sends and edited turns already have a canonical user entry.
      // Prepare from that transcript without appending the prompt again.
      const { browserContext, ...durableBody } = body;
      let prepared: Awaited<ReturnType<ContextManager["prepare"]>>;
      let run;
      try {
        // Reservation capabilities are live, host-local state. Keep them on
        // the in-memory execution request, never in the durable run payload.
        const durableRequest = { ...durableBody, model: executionRouteId, ...(persistedMessage ? { messages: [] } : {}) };
        const executionRequest = { ...durableRequest, ...(browserContext ? { browserContext } : {}), messages: persistedMessage ? [] : hydratedMessages };
        prepared = await context.prepare(executionRequest, contextTokensForRequest(executionRequest, principal?.user.id));
        // Recheck after asynchronous context preparation to close the race
        // between two callers trying to claim the same durable replacement.
        if (persistedMessage) requireNoActiveReplacementRun(store, persistedMessage);
        run = agentRuns.start(prepared.request, principal?.user.id, persistedMessage ? [] : body.messages, durableRequest, undefined, transcriptAttachments, principal?.device?.id,
          pendingReservation && executionIntentId ? { reservation: pendingReservation, release: () => executionIntents?.release(executionIntentId) } : undefined);
      }
      catch (error) {
        const concurrent = body.clientRequestId ? store.agentRunForClientRequest(body.clientRequestId) : undefined;
        if (concurrent && canAccessOwner(principal, concurrent.ownerUserId)) {
          // The concurrent winner adopted this same declaration; releasing it
          // here would cancel the reservation the winning run is waiting on.
          return reply.code(200).send({ protocolVersion: PROTOCOL_VERSION, data: concurrent, idempotentReplay: true });
        }
        // Adoption happens before context preparation and durable run creation;
        // if either step fails, no real job owns the reservation anymore.
        if (executionIntentId) await executionIntents?.release(executionIntentId);
        throw error;
      }
      security?.audit("agent-run.created", principal?.user.id, "agent-run", run.id, {
        routeId: run.routeId,
        connectionId: session?.connectionId,
        publicRouteId: body.model,
        compacted: prepared.compacted,
      });
      return reply.code(202).send({
        protocolVersion: PROTOCOL_VERSION,
        data: run,
        queue: agentRuns.queue(principal?.user.role === "administrator" ? undefined : principal?.user.id).find((item) => item.runId === run.id),
        context: {
          compacted: prepared.compacted,
          estimatedInputTokens: prepared.estimatedInputTokens,
          budgetTokens: prepared.budgetTokens,
          estimatedContextTokens: prepared.estimatedContextTokens,
        },
      });
    } catch (error) {
      if (error instanceof ActiveSessionRunError) return reply.code(409).send({ error: error.message, activeRunId: error.runId });
      if (error instanceof AgentQueueCapacityError) reply.header("retry-after", "2");
      // A saved send that the host refuses outright (removed route, invalid
      // request) would otherwise be re-submitted on every chat open.
      if (error instanceof TypeError || error instanceof RouteNotFoundError) {
        try {
          const source = request.body && typeof request.body === "object" ? request.body as Record<string, unknown> : {};
          const entry = typeof source.persistedMessageId === "string" ? store.getTranscriptEntry(source.persistedMessageId) : undefined;
          if (entry?.kind === "message" && entry.role === "user" && entry.content.runRequest && canAccessOwner(principals.get(request), store.getSession(entry.sessionId)?.ownerUserId)) {
            abandonPendingSubmission(store, entry, errorMessage(error));
          }
        } catch { /* the original refusal stays the response */ }
      }
      return reply.code(error instanceof AgentCoordinatorClosedError ? 503 : error instanceof SecurityPolicyError || error instanceof AgentQueueCapacityError ? 429 : error instanceof RouteNotFoundError ? 404 : 400).send({ error: errorMessage(error) });
    }
  });

  app.get("/api/v1/agent/runs", async (request) => {
    const principal = principals.get(request);
    const query = request.query as { limit?: string };
    return {
      protocolVersion: PROTOCOL_VERSION,
      data: agentRuns.list(
        principal?.user.role === "administrator" ? undefined : principal?.user.id,
        Math.min(toNonNegativeInteger(query.limit, 100), 1000),
      ),
    };
  });

  app.get("/api/v1/work/queue", async (request) => {
    const principal = principals.get(request);
    const administrator = principal?.user.role === "administrator";
    const ownerUserId = administrator ? undefined : principal?.user.id;
    const tasks = agentRuns.queue(ownerUserId).map((item) => ({ id: item.runId, kind: "agent" as const, lane: "gpu" as const, routeId: item.routeId, status: item.status, position: item.position, depth: item.depth, enqueuedAt: item.createdAt, ...(item.ownerUserId ? { ownerUserId: item.ownerUserId } : {}), ...(item.sessionId ? { sessionId: item.sessionId } : {}), ...(item.sessionTitle ? { label: item.sessionTitle } : {}), ...(item.projectName ? { projectName: item.projectName } : {}) }));
      const inference = scheduler.snapshot()
        .filter((item) => !item.context.runId)
        .filter((item) => administrator || !item.context.ownerUserId || item.context.ownerUserId === ownerUserId)
        .map((item) => ({ id: item.id, kind: item.kind, lane: item.lane, routeId: item.routeId, status: item.status, position: item.position, enqueuedAt: item.enqueuedAt, ...item.context }));
    return {
      protocolVersion: PROTOCOL_VERSION,
      data: [...tasks, ...inference],
    };
  });

  app.delete("/api/v1/work/queue/:workId", async (request, reply) => {
    const workId = (request.params as { workId: string }).workId;
    const principal = principals.get(request);
    const run = agentRuns.get(workId);
    if (run && !canAccessOwner(principal, run.ownerUserId)) return reply.code(403).send({ error: "Queue item access denied" });
    const scheduled = scheduler.snapshot().find((item) => item.id === workId);
    if (scheduled?.context.ownerUserId && !canAccessOwner(principal, scheduled.context.ownerUserId)) return reply.code(403).send({ error: "Queue item access denied" });
    const cancelled = run ? agentRuns.cancel(workId) : scheduler.cancel(workId);
    if (!cancelled) return reply.code(404).send({ error: "Queue item not found" });
    return reply.code(204).send();
  });

  app.get("/api/v1/sessions/:sessionId/agent-run-state", async (request, reply) => {
    const sessionId = (request.params as { sessionId: string }).sessionId;
    const session = store.getSession(sessionId);
    if (!session) return reply.code(404).send({ error: "Session not found" });
    if (!canAccessOwner(principals.get(request), session.ownerUserId)) return reply.code(403).send({ error: "Session access denied" });
    return { protocolVersion: PROTOCOL_VERSION, data: agentRuns.getSessionRecovery(sessionId) ?? null };
  });

  app.get("/api/v1/agent/runs/:runId", async (request, reply) => {
    const run = agentRuns.get((request.params as { runId: string }).runId);
    if (!run) return reply.code(404).send({ error: "Run not found" });
    if (!canAccessOwner(principals.get(request), run.ownerUserId)) return reply.code(403).send({ error: "Run access denied" });
    return { protocolVersion: PROTOCOL_VERSION, data: run };
  });

  app.get("/api/v1/agent/runs/:runId/usage", async (request, reply) => {
    const runId = (request.params as { runId: string }).runId;
    const run = agentRuns.get(runId);
    if (!run) return reply.code(404).send({ error: "Run not found" });
    if (!canAccessOwner(principals.get(request), run.ownerUserId)) return reply.code(403).send({ error: "Run access denied" });
    return { protocolVersion: PROTOCOL_VERSION, data: store.listRequestUsageForRun(runId) };
  });

  app.get("/api/v1/agent/runs/:runId/plan", async (request, reply) => {
    const runId = (request.params as { runId: string }).runId;
    const run = agentRuns.get(runId);
    if (!run) return reply.code(404).send({ error: "Agent run not found" });
    if (!canAccessOwner(principals.get(request), run.ownerUserId)) return reply.code(403).send({ error: "Agent run access denied" });
    const plan = store.getAgentRunPlan(runId);
    if (!plan) return reply.code(404).send({ error: "Agent plan not found" });
    return { protocolVersion: PROTOCOL_VERSION, data: plan };
  });

  app.delete("/api/v1/agent/runs/:runId", async (request, reply) => {
    const runId = (request.params as { runId: string }).runId;
    const run = agentRuns.get(runId);
    if (!run) return reply.code(404).send({ error: "Run not found" });
    if (!canAccessOwner(principals.get(request), run.ownerUserId)) return reply.code(403).send({ error: "Run access denied" });
    if (!agentRuns.cancel(runId)) return reply.code(409).send({ error: "Run is no longer active" });
    return reply.code(202).send({ data: { id: runId, cancellationRequested: true } });
  });

  app.post("/api/v1/agent/runs/:runId/steer", async (request, reply) => {
    try {
      const runId = (request.params as { runId: string }).runId;
      const run = agentRuns.get(runId);
      if (!run) return reply.code(404).send({ error: "Run not found" });
      if (!canAccessOwner(principals.get(request), run.ownerUserId)) return reply.code(403).send({ error: "Run access denied" });
      const text = requireString(requireRecord(request.body).text, "text").trim();
      if (!text) throw new TypeError("text must not be empty");
      try {
        const steered = await agentRuns.steer(runId, text);
        if (!steered) return reply.code(409).send({ error: "This run cannot be steered right now" });
      } catch (error) {
        return reply.code(409).send({ error: errorMessage(error) });
      }
      security?.audit("agent-run.steered", principals.get(request)?.user.id, "agent-run", runId, { routeId: run.routeId });
      return { data: { id: runId, steered: true } };
    } catch (error) {
      return reply.code(400).send({ error: errorMessage(error) });
    }
  });

  app.post("/api/v1/agent/runs/:runId/resume", async (request, reply) => {
    const sourceRunId = (request.params as { runId: string }).runId;
    const source = agentRuns.get(sourceRunId);
    if (!source) return reply.code(404).send({ error: "Run not found" });
    const principal = principals.get(request);
    if (!canAccessOwner(principal, source.ownerUserId)) return reply.code(403).send({ error: "Run access denied" });
    const existingResume = store.agentRunResumedFrom(sourceRunId);
    if (existingResume) return reply.code(200).send({ protocolVersion: PROTOCOL_VERSION, data: existingResume, resumedFrom: sourceRunId, idempotentReplay: true });
    if (!source.resumable || !source.checkpoint || !source.sessionId) return reply.code(409).send({ error: "Run is not resumable" });
    const confirmUnsafe = requireRecord(request.body ?? {}).confirmUnsafe === true;
    if (source.checkpoint.resumeSafety === "review-required" && !confirmUnsafe) return reply.code(409).send({ error: "The interrupted run had an unfinished tool or approval. Review is required before continuing.", requiresConfirmation: true, checkpoint: source.checkpoint });
    const durable = store.getAgentRunRequest(sourceRunId);
    if (!durable) return reply.code(409).send({ error: "The original run predates durable continuation support" });
    const recoveryInstruction = buildRecoveryInstruction(sourceRunId, source.checkpoint);
    const { clientRequestId: _sourceRequestId, ...resumeBase } = durable;
    const resumeRequest: AgentRunRequest = { ...resumeBase, sessionId: source.sessionId, messages: [{ role: "system", content: recoveryInstruction }] };
    try {
      if (principal && !security?.authorizeRoute(principal, resumeRequest.model)) return reply.code(403).send({ error: "Route access denied" });
      if (principal) security?.enforceQuota(principal, recoveryInstruction.length, resumeRequest.maxTokens ?? principal.quota.maxOutputTokens, agentRuns.queue(principal.user.id).length);
      const prepared = await context.prepare(resumeRequest, contextTokensForRequest(resumeRequest, principal?.user.id ?? source.ownerUserId));
      if (!store.claimAgentRunResume(sourceRunId)) {
        const concurrentResume = store.agentRunResumedFrom(sourceRunId);
        if (concurrentResume) return reply.code(200).send({ protocolVersion: PROTOCOL_VERSION, data: concurrentResume, resumedFrom: sourceRunId, idempotentReplay: true });
        return reply.code(409).send({ error: "This run is already being resumed" });
      }
      try {
        const run = agentRuns.start(prepared.request, principal?.user.id ?? source.ownerUserId, [], resumeRequest, sourceRunId, [], principal?.device?.id ?? source.ownerDeviceId);
        security?.audit("agent-run.resumed", principal?.user.id, "agent-run", run.id, { sourceRunId, resumeSafety: source.checkpoint.resumeSafety });
        return reply.code(202).send({ protocolVersion: PROTOCOL_VERSION, data: run, resumedFrom: sourceRunId, checkpoint: source.checkpoint });
      } catch (error) { store.setAgentRunResumable(sourceRunId, true); throw error; }
    } catch (error) {
      if (error instanceof AgentQueueCapacityError) reply.header("retry-after", "2");
      return reply.code(error instanceof AgentCoordinatorClosedError ? 503 : error instanceof SecurityPolicyError || error instanceof AgentQueueCapacityError ? 429 : error instanceof RouteNotFoundError ? 404 : 400).send({ error: errorMessage(error) });
    }
  });

  app.get("/api/v1/agent/runs/:runId/events", async (request, reply) => {
    const runId = (request.params as { runId: string }).runId;
    const run = agentRuns.get(runId);
    if (!run) return reply.code(404).send({ error: "Run not found" });
    if (!canAccessOwner(principals.get(request), run.ownerUserId)) return reply.code(403).send({ error: "Run access denied" });
    const query = request.query as { after?: string; stream?: string };
    const headerAfter = typeof request.headers["last-event-id"] === "string" ? request.headers["last-event-id"] : undefined;
    const after = toNonNegativeInteger(query.after ?? headerAfter, 0);
    if (query.stream !== "true" && !String(request.headers.accept ?? "").includes("text/event-stream")) {
      return { protocolVersion: PROTOCOL_VERSION, run: agentRuns.get(runId), events: agentRuns.eventsAfter(runId, after) };
    }
    reply.hijack();
    reply.raw.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache, no-transform", connection: "keep-alive" });
    let last = after;
    let closed = false;
    const heartbeatController = new AbortController();
    let stopHeartbeat = () => undefined as void;
    let unsubscribe = () => undefined as void;
    const close = () => {
      if (closed) return;
      closed = true;
      unsubscribe();
      stopHeartbeat();
      heartbeatController.abort();
      if (!reply.raw.writableEnded) reply.raw.end();
    };
    const send = (event: { sequence: number; type: string }) => {
      if (closed || event.sequence <= last) return;
      last = event.sequence;
      reply.raw.write(`id: ${event.sequence}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    };
    unsubscribe = agentRuns.subscribe(runId, (event) => {
      send(event);
      if (isTerminalAgentEvent(event.type)) close();
    });
    // Replay the whole backlog, not one capped page: live delivery only sends
    // events after `last`, so anything past the first page would be lost.
    // This loop is synchronous, so no live event can interleave with it.
    for (let page = agentRuns.eventsAfter(runId, last); page.length > 0 && !closed; page = agentRuns.eventsAfter(runId, last)) {
      const before = last;
      for (const event of page) send(event);
      if (last === before) break;
    }
    if (isTerminalRun(agentRuns.get(runId)?.status)) {
      close();
    } else if (!closed) {
      // Idle runs (approval waits, long tools, model loads) write nothing for
      // minutes; a comment line keeps clients' body-idle timeouts from firing.
      stopHeartbeat = startSseHeartbeat(reply.raw, heartbeatController.signal, close);
      request.raw.once("aborted", close);
      reply.raw.once("close", close);
    }
  });
}

/** Continue safe agent runs that were interrupted by an unexpected host
 * restart. This is deliberately narrower than the manual resume endpoint:
 * unfinished mutations or approvals require a human review and are never
 * replayed automatically. The source run is claimed before asynchronous
 * preparation so a desktop retry cannot race startup recovery. */
export async function resumeHostRestartedRuns(options: HostRestartRecoveryOptions): Promise<HostRestartRecoveryResult> {
  const result: HostRestartRecoveryResult = { resumed: 0, skipped: 0, failed: 0 };
  for (const source of options.store.listResumableHostRestartAgentRuns()) {
    const skip = (reason: string): void => {
      result.skipped += 1;
      options.onSkip?.(source, reason);
    };
    if (!source.sessionId || source.error !== "host_restarted") {
      skip("not a host-restart interruption");
      continue;
    }
    // Only the latest eligible attempt for a session may resume. This prevents
    // repeated crashes from creating a fan-out of continuation runs.
    if (options.store.latestSessionAgentRun(source.sessionId)?.id !== source.id) {
      skip("a newer session attempt is already authoritative");
      continue;
    }
    if (options.store.agentRunResumedFrom(source.id)) {
      skip("continuation already exists");
      continue;
    }
    const checkpoint = source.checkpoint;
    if (!source.resumable || !checkpoint || checkpoint.resumeSafety !== "safe") {
      skip("checkpoint requires review");
      continue;
    }
    const durable = options.store.getAgentRunRequest(source.id);
    if (!durable) {
      skip("original request is not durably available");
      continue;
    }

    let principal: AuthenticatedPrincipal | undefined;
    if (options.security && source.ownerUserId) {
      try {
        principal = options.security.principalForUser(source.ownerUserId);
      } catch (error) {
        skip(`owner is no longer authorized: ${errorMessage(error)}`);
        continue;
      }
    }
    const ownerUserId = principal?.user.id ?? source.ownerUserId;
    const recoveryInstruction = buildRecoveryInstruction(source.id, checkpoint);
    const { clientRequestId: _sourceRequestId, ...resumeBase } = durable;
    const resumeRequest: AgentRunRequest = {
      ...resumeBase,
      sessionId: source.sessionId,
      messages: [{ role: "system", content: recoveryInstruction }],
    };
    if (principal && !options.security?.authorizeRoute(principal, resumeRequest.model)) {
      skip("route is no longer authorized");
      continue;
    }
    if (options.security && !principal && resumeRequest.model !== "default") {
      skip("the owner identity needed to restore this route is unavailable");
      continue;
    }
    if (!options.store.claimAgentRunResume(source.id)) {
      skip(options.store.agentRunResumedFrom(source.id) ? "continuation won a concurrent race" : "continuation claim was lost");
      continue;
    }
    try {
      const prepared = await options.context.prepare(
        resumeRequest,
        options.contextTokensForRequest(resumeRequest, ownerUserId),
      );
      const run = options.agentRuns.start(
        prepared.request,
        ownerUserId,
        [],
        resumeRequest,
        source.id,
        [],
        source.ownerDeviceId,
      );
      options.security?.audit("agent-run.resumed", ownerUserId, "agent-run", run.id, {
        sourceRunId: source.id,
        resumeSafety: checkpoint.resumeSafety,
        automatic: true,
      });
      result.resumed += 1;
    } catch (error) {
      // If start created a child before surfacing an error, keep the source
      // claimed; otherwise make the normal manual recovery path available.
      if (!options.store.agentRunResumedFrom(source.id)) options.store.setAgentRunResumable(source.id, true);
      result.failed += 1;
      options.onError?.(source, error);
    }
  }
  return result;
}

function buildRecoveryInstruction(sourceRunId: string, checkpoint: AgentRunCheckpoint): string {
  const completed = checkpoint.completedTools.map((tool) => `- ${tool.toolName} (${tool.toolCallId})${tool.isError ? " failed" : " completed"}`).join("\n") || "- none";
  const inFlight = checkpoint.inFlightTools.map((tool) => `- ${tool.toolName} (${tool.toolCallId})`).join("\n") || "- none";
  return `[fitz.recovery@1]\nContinue the interrupted Fitz task from durable checkpoint ${sourceRunId}:${checkpoint.sequence}.\n\nCompleted tool calls:\n${completed}\n\nTool calls that were in flight when execution stopped:\n${inFlight}\n\nRecovery rules:\n1. Inspect the current workspace/state before acting.\n2. Treat completed tool calls as already applied; do not blindly repeat mutations.\n3. Treat in-flight tool calls as having an unknown outcome; verify their effects before retrying.\n4. Continue toward the user's original goal and report the recovered result normally.`;
}

function parseAgentRunRequest(value: unknown): AgentRunRequest {
  const parsed = parseChatCompletionRequest(value);
  const source = requireRecord(value);
  const accessMode = source.accessMode === "ask" || source.accessMode === "read-only" ? source.accessMode : "full";
  return {
    model: parsed.model,
    messages: parsed.messages,
    effort: parseAgentEffort(source.effort),
    ...(parsed.max_tokens !== undefined ? { maxTokens: parsed.max_tokens } : {}),
    ...(parsed.temperature !== undefined ? { temperature: parsed.temperature } : {}),
    ...(typeof source.sessionId === "string" ? { sessionId: source.sessionId } : {}),
    ...(source.attachments !== undefined ? { attachments: parseAttachmentReferences(source.attachments) } : {}),
    accessMode,
    ...(typeof source.clientRequestId === "string" && source.clientRequestId.trim() ? { clientRequestId: validateClientRequestId(source.clientRequestId) } : {}),
    ...(Number.isSafeInteger(source.clientRetryCount) && Number(source.clientRetryCount) > 0 ? { clientRetryCount: Number(source.clientRetryCount) } : {}),
    ...(typeof source.executionIntentId === "string" && source.executionIntentId.trim() ? { executionIntentId: source.executionIntentId.trim() } : {}),
    ...(source.browserContext !== undefined ? { browserContext: parseBrowserAgentContext(source.browserContext) } : {}),
  };
}

function parseBrowserAgentContext(value: unknown): NonNullable<AgentRunRequest["browserContext"]> {
  const source = requireRecord(value);
  const endpoint = requireString(source.endpoint, "browserContext.endpoint");
  if (endpoint.length > 2_048) throw new TypeError("browserContext.endpoint is too long");
  let parsed: URL;
  try { parsed = new URL(endpoint); } catch { throw new TypeError("browserContext.endpoint is invalid"); }
  if (parsed.protocol !== "http:" || parsed.hostname !== "127.0.0.1" || !parsed.port || parsed.pathname !== "/browser"
    || parsed.username || parsed.password || parsed.search || parsed.hash) throw new TypeError("browserContext.endpoint is not an allowed desktop bridge");
  const token = requireString(source.token, "browserContext.token");
  if (!/^[0-9a-f]{64}$/.test(token)) throw new TypeError("browserContext.token is invalid");
  const url = requireString(source.url, "browserContext.url");
  if (url.length > 4_096) throw new TypeError("browserContext.url is too long");
  let page: URL;
  try { page = new URL(url); } catch { throw new TypeError("browserContext.url is invalid"); }
  if ((page.protocol !== "http:" && page.protocol !== "https:") || page.username || page.password) throw new TypeError("browserContext.url is invalid");
  const title = typeof source.title === "string" ? source.title.slice(0, 512) : "";
  return { endpoint: parsed.toString(), token, url: page.toString(), title };
}

function isLoopbackAddress(value: string): boolean { return value === "127.0.0.1" || value === "::1" || value === "::ffff:127.0.0.1"; }

function requirePersistedUserMessage(messageId: string, request: AgentRunRequest, store: SqliteStore) {
  if (!request.sessionId) throw new TypeError("persistedMessageId requires sessionId");
  if (request.attachments?.length) throw new TypeError("persistedMessageId cannot be combined with new attachments");
  if (request.messages.length !== 1 || request.messages[0]?.role !== "user" || typeof request.messages[0].content !== "string") {
    throw new TypeError("persistedMessageId requires exactly one text user message");
  }
  const entry = store.getTranscriptEntry(messageId);
  if (!entry || entry.sessionId !== request.sessionId || entry.kind !== "message" || entry.role !== "user") {
    throw new TypeError("persistedMessageId does not identify a user message in this session");
  }
  if (hasNewerConversationActivity(store, entry)) {
    abandonPendingSubmission(store, entry, "newer_conversation_activity");
    throw new TypeError("persistedMessageId has newer conversation activity");
  }
  if (entry.content.text !== request.messages[0].content) {
    throw new TypeError("persistedMessageId content does not match the submitted message");
  }
  return entry;
}

function hasNewerConversationActivity(store: SqliteStore, entry: TranscriptEntryRecord): boolean {
  let after = entry.sequence;
  while (true) {
    const page = store.transcriptAfter(entry.sessionId, after, 1_000);
    if (page.some((candidate) => candidate.kind !== "compaction")) return true;
    if (page.length < 1_000) return false;
    after = page.at(-1)!.sequence;
  }
}

/** The chat already has a queued or running reply. The client should follow
 * that run instead of reporting a failure. */
export class ActiveSessionRunError extends Error {
  constructor(readonly runId: string) { super("This chat already has a reply in progress"); this.name = "ActiveSessionRunError"; }
}

export function activeSessionRun(store: SqliteStore, sessionId: string) {
  const latest = store.latestSessionAgentRun(sessionId);
  return latest?.status === "queued" || latest?.status === "running" ? latest : undefined;
}

function requireNoActiveReplacementRun(store: SqliteStore, entry: TranscriptEntryRecord): void {
  const active = activeSessionRun(store, entry.sessionId);
  if (active) throw new ActiveSessionRunError(active.id);
}

/** A saved send that can never be admitted (the chat moved on) must stop
 * being offered as a pending submission, or every chat open retries it. */
function abandonPendingSubmission(store: SqliteStore, entry: TranscriptEntryRecord, reason: string): void {
  const { runRequest, ...content } = entry.content;
  if (!runRequest) return;
  store.upsertTranscriptEntry({ ...entry, content: { ...content, abandonedRunRequest: runRequest, abandonedReason: reason } });
}

function parseAttachmentReferences(value: unknown): Array<{ artifactId: string }> {
  if (!Array.isArray(value) || value.length > 16) throw new TypeError("attachments must be an array of at most 16 artifact references");
  return value.map((entry, index) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry) || typeof (entry as { artifactId?: unknown }).artifactId !== "string") throw new TypeError(`attachments[${index}].artifactId is required`);
    const artifactId = (entry as { artifactId: string }).artifactId.trim();
    if (!artifactId || artifactId.length > 128) throw new TypeError(`attachments[${index}].artifactId is invalid`);
    return { artifactId };
  });
}

function attachRecentImageResult(request: AgentRunRequest, store: SqliteStore): AgentRunRequest {
  if (!request.sessionId || request.attachments?.length || !request.messages.some((message) => message.role === "user")) return request;
  const artifactId = recentImageResultArtifactId(request.sessionId, store);
  return artifactId ? { ...request, attachments: [{ artifactId }] } : request;
}

export function recentImageResultArtifactId(sessionId: string, store: SqliteStore): string | undefined {
  const job = store.listMediaJobs({ sessionId, status: "completed", limit: 100 })
    .find((candidate) => candidate.modality === "image" && candidate.artifactId && candidate.completedAt);
  if (!job?.artifactId || !job.completedAt) return undefined;
  const completedAt = job.completedAt;
  const artifact = store.getArtifact(job.artifactId);
  if (!artifact || artifact.sessionId !== sessionId) return undefined;

  // Native media commands are transcript messages created before their job
  // completes. Any later user/assistant message means the visual result has
  // already had its one implicit follow-up turn and must not leak forward.
  let after = 0;
  while (true) {
    const page = store.transcriptAfter(sessionId, after, 1_000);
    if (page.some((entry) => entry.kind === "message" && entry.createdAt > completedAt)) return undefined;
    if (page.length < 1_000) break;
    after = page.at(-1)!.sequence;
  }
  return job.artifactId;
}

/** Rebuild historical uploads from their canonical references, including for
 * edit/regenerate, resumed runs and manual compaction. The transcript stays small
 * and deleting an old upload does not prevent the rest of the chat from continuing. */
export function createTranscriptMessageHydrator(store: SqliteStore, artifacts: ArtifactRepository): TranscriptMessageHydrator {
  return async (entry, message) => {
    if (entry.kind !== "message" || !Array.isArray(entry.content.attachments)) return message;
    const references: Array<{ artifactId: string }> = [];
    const unavailable: string[] = [];
    for (const attachment of entry.content.attachments) {
      if (!attachment || typeof attachment !== "object" || typeof attachment.id !== "string") continue;
      const artifact = store.getArtifact(attachment.id);
      if (artifact?.sessionId === entry.sessionId) references.push({ artifactId: artifact.id });
      else unavailable.push(`[Attachment unavailable: ${typeof attachment.name === "string" ? attachment.name : attachment.id}]`);
    }
    const [hydrated] = await hydrateAttachments({ sessionId: entry.sessionId, messages: [message], attachments: references }, store, artifacts);
    if (!unavailable.length) return hydrated!;
    const content = hydrated!.content;
    return { ...hydrated!, content: [...(typeof content === "string" ? [{ type: "text" as const, text: content }] : content), { type: "text" as const, text: unavailable.join("\n") }] };
  };
}

async function hydrateAttachments(request: Pick<AgentRunRequest, "sessionId" | "messages" | "attachments">, store: SqliteStore, artifacts: ArtifactRepository): Promise<AgentRunRequest["messages"]> {
  if (!request.attachments?.length) return request.messages;
  if (!request.sessionId) throw new TypeError("Attachments require a chat session");
  const textBlocks: string[] = [];
  const imageParts: Array<{ type: "image_url"; image_url: { url: string } }> = [];
  let textCharacters = 0;
  let totalBytes = 0;
  for (const reference of request.attachments) {
    const artifact = store.getArtifact(reference.artifactId);
    if (!artifact || artifact.sessionId !== request.sessionId) throw new TypeError(`Attachment is unavailable: ${reference.artifactId}`);
    const bytes = await artifacts.read(artifact.id);
    if (!bytes) throw new TypeError(`Attachment content is unavailable: ${artifact.name}`);
    totalBytes += bytes.byteLength;
    if (totalBytes > 10_000_000) throw new TypeError("Attachments are too large for one chat message (maximum 10 MB total)");
    const prepared = await prepareAttachment(artifact, bytes);
    if (prepared.imageDataUrl) imageParts.push({ type: "image_url", image_url: { url: prepared.imageDataUrl } });
    if (!prepared.text) continue;
    textCharacters += prepared.text.length;
    if (textCharacters > 160_000) throw new TypeError("The attached text is too large for one chat message (maximum 160,000 characters)");
    textBlocks.push(prepared.text);
  }
  const messages = request.messages.map((message) => ({ ...message }));
  let index = messages.length - 1;
  while (index >= 0 && messages[index]?.role !== "user") index -= 1;
  if (index < 0) throw new TypeError("Attachments require a user message");
  const message = messages[index]!;
  const existing = typeof message.content === "string" ? [{ type: "text" as const, text: message.content }] : [...message.content];
  const attachmentText = textBlocks.join("\n\n");
  const parts = [...existing, ...(attachmentText ? [{ type: "text" as const, text: `\n\n${attachmentText}` }] : []), ...imageParts];
  messages[index] = { ...message, content: parts.length === 1 && parts[0]?.type === "text" ? parts[0].text : parts };
  return messages;
}

function attachmentRecords(request: AgentRunRequest, store: SqliteStore) {
  if (!request.attachments?.length) return [];
  if (!request.sessionId) throw new TypeError("Attachments require a chat session");
  return request.attachments.map((reference) => {
    const artifact = store.getArtifact(reference.artifactId);
    if (!artifact || artifact.sessionId !== request.sessionId) throw new TypeError(`Attachment is unavailable: ${reference.artifactId}`);
    return artifact;
  });
}

function parseAgentEffort(value: unknown): "light" | "normal" | "high" {
  if (value === undefined) return "normal";
  if (value === "medium") return "normal";
  if (value === "light" || value === "normal" || value === "high") return value;
  throw new TypeError("effort must be light, medium, or high");
}

function validateClientRequestId(value: string): string {
  const normalized = value.trim();
  if (normalized.length > 128 || !/^[A-Za-z0-9._:-]+$/.test(normalized)) throw new TypeError("clientRequestId is invalid");
  return normalized;
}

function contentTextLength(content: string | Array<{ type: string; text?: string }>): number {
  if (typeof content === "string") return content.length;
  return content.reduce((total, part) => total + (part.type === "text" ? (part.text ?? "").length : 0), 0);
}

function canAccessOwner(principal: AuthenticatedPrincipal | undefined, ownerUserId: string | undefined): boolean {
  return !principal || principal.user.role === "administrator" || principal.user.id === ownerUserId;
}

function isTerminalRun(status: string | undefined): boolean {
  return status === "completed" || status === "failed" || status === "cancelled" || status === "interrupted";
}

function isTerminalAgentEvent(type: string): boolean {
  return type === "run.completed" || type === "run.failed" || type === "run.cancelled" || type === "run.interrupted";
}

function requireRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new TypeError("Request body must be an object");
  return value as Record<string, unknown>;
}

function requireString(value: unknown, name: string): string {
  if (typeof value !== "string" || value.trim() === "") throw new TypeError(`${name} is required`);
  return value;
}

function toNonNegativeInteger(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : fallback;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
