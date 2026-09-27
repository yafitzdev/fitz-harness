import type { FastifyInstance } from "fastify";
import type { ExecutionIntentPriority, ExecutionIntentSource } from "@fitz/protocol";
import { RouteNotFoundError, type ResolvedRoute, type RouteResolver } from "@fitz/inference-core";
import { SecurityPolicyError, type AuthenticatedPrincipal, type SecurityService } from "@fitz/security";
import { ExecutionIntentManager } from "./execution-intents.js";

export interface RegisterExecutionIntentRoutesOptions {
  app: FastifyInstance;
  intents: ExecutionIntentManager;
  routes?: RouteResolver;
  resolveRoute?: (routeId: string, ownerUserId?: string) => ResolvedRoute;
  principals: WeakMap<object, AuthenticatedPrincipal>;
  security?: SecurityService;
}

/** HTTP control plane for ephemeral execution intents. */
export function registerExecutionIntentRoutes(options: RegisterExecutionIntentRoutesOptions): void {
  const { app, intents, principals, security } = options;

  app.post("/api/v1/intents", async (request, reply) => {
    try {
      const body = requireRecord(request.body);
      const id = requireString(body.id, "id");
      const type = requireString(body.type, "type");
      const payload = body.payload === undefined ? {} : requireRecord(body.payload);
      const principal = principals.get(request);
      authorizeIntentRoute(type, payload, principal, security, resolveRoute(options));
      const record = await intents.declare({
        id,
        type,
        payload,
        ...(typeof body.sessionId === "string" && body.sessionId ? { sessionId: body.sessionId } : {}),
        source: parseSource(body.source),
        priority: parsePriority(body.priority),
        ...(body.ttlMs !== undefined ? { ttlMs: requirePositiveNumber(body.ttlMs, "ttlMs") } : {}),
        ...(principal ? { ownerUserId: principal.user.id } : {}),
      });
      return reply.code(202).send({ data: record });
    } catch (error) {
      return reply.code(error instanceof RouteNotFoundError ? 404 : error instanceof SecurityPolicyError ? 403 : 400).send({ error: errorMessage(error) });
    }
  });

  app.get("/api/v1/intents", async (request) => {
    const principal = principals.get(request);
    return { data: intents.list(principal?.user.role === "administrator" ? undefined : principal?.user.id) };
  });

  app.get("/api/v1/intents/:intentId", async (request, reply) => {
    const id = requireString((request.params as { intentId?: unknown }).intentId, "intentId");
    const record = intents.get(id);
    if (!record) return reply.code(404).send({ error: "Execution intent not found" });
    if (!canAccess(record.ownerUserId, principals.get(request))) return reply.code(403).send({ error: "Execution intent access denied" });
    return { data: record };
  });

  app.patch("/api/v1/intents/:intentId", async (request, reply) => {
    try {
      const id = requireString((request.params as { intentId?: unknown }).intentId, "intentId");
      const existing = intents.get(id);
      if (!existing) return reply.code(404).send({ error: "Execution intent not found" });
      const principal = principals.get(request);
      if (!canAccess(existing.ownerUserId, principal)) return reply.code(403).send({ error: "Execution intent access denied" });
      const body = requireRecord(request.body);
      const type = body.type === undefined ? existing.type : requireString(body.type, "type");
      const payload = body.payload === undefined ? existing.payload : requireRecord(body.payload);
      authorizeIntentRoute(type, payload, principal, security, resolveRoute(options));
      const data = await intents.update(id, {
        type,
        payload,
        ...(body.ttlMs !== undefined ? { ttlMs: requirePositiveNumber(body.ttlMs, "ttlMs") } : {}),
      });
      return { data };
    } catch (error) {
      return reply.code(error instanceof RouteNotFoundError ? 404 : error instanceof SecurityPolicyError ? 403 : 400).send({ error: errorMessage(error) });
    }
  });

  app.delete("/api/v1/intents/:intentId", async (request, reply) => {
    const id = requireString((request.params as { intentId?: unknown }).intentId, "intentId");
    const existing = intents.get(id);
    if (!existing) return reply.code(404).send({ error: "Execution intent not found" });
    if (!canAccess(existing.ownerUserId, principals.get(request))) return reply.code(403).send({ error: "Execution intent access denied" });
    await intents.release(id);
    return reply.code(204).send();
  });
}

function authorizeIntentRoute(type: string, payload: Record<string, unknown>, principal: AuthenticatedPrincipal | undefined, security: SecurityService | undefined, routes: (routeId: string, ownerUserId?: string) => ResolvedRoute): void {
  if (type !== "chat.generate" && type !== "media.generate") return;
  const modality = typeof payload.modality === "string" ? payload.modality : undefined;
  const routeId = typeof payload.routeId === "string" ? payload.routeId : type === "media.generate" ? modality : "default";
  if (!routeId) throw new TypeError("Media intents require a modality or routeId");
  routes(routeId, principal?.user.id);
  if (principal && !security?.authorizeRoute(principal, routeId)) throw new SecurityPolicyError("Route access denied");
}

function resolveRoute(options: RegisterExecutionIntentRoutesOptions): (routeId: string, ownerUserId?: string) => ResolvedRoute {
  if (options.resolveRoute) return options.resolveRoute;
  if (options.routes) return (routeId) => options.routes!.resolve(routeId);
  throw new TypeError("Execution intent routes require a route resolver");
}

function canAccess(ownerUserId: string | undefined, principal: AuthenticatedPrincipal | undefined): boolean {
  return ownerUserId === undefined || principal?.user.role === "administrator" || ownerUserId === principal?.user.id;
}

function requireRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new TypeError("Request body must be an object");
  return value as Record<string, unknown>;
}
function requireString(value: unknown, name: string): string {
  if (typeof value !== "string" || !value.trim()) throw new TypeError(`${name} is required`);
  return value.trim();
}
function requirePositiveNumber(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) throw new TypeError(`${name} must be a positive number`);
  return value;
}
function parseSource(value: unknown): ExecutionIntentSource {
  return value === undefined || value === "composer" || value === "tool" || value === "system" ? value ?? "composer" : (() => { throw new TypeError("source is invalid"); })();
}
function parsePriority(value: unknown): ExecutionIntentPriority {
  return value === undefined || value === "background" || value === "foreground" || value === "committed" ? value ?? "foreground" : (() => { throw new TypeError("priority is invalid"); })();
}
function errorMessage(error: unknown): string { return error instanceof Error ? error.message : String(error); }
