/**
 * The host's custom (non-Pi-native) agent tools, composed in one place.
 *
 * `buildCustomToolDefinitions` is the single source of truth for the tools the
 * agent runtime registers per run (wired through `PiAgentRuntime.customTools`).
 * `listCustomToolSummaries` combines that per-run composition with the
 * runtime-owned Fitz core inventory for the Plugins page's Built-in section.
 * Internal overrides of Pi-native definitions are deliberately omitted.
 */

import { FITZ_CORE_TOOL_SUMMARIES, requiredInitialSubagentRoutes, type ToolDefinition } from "@fitz/agent-pi";
import type { SecurityService } from "@fitz/security";
import type { SqliteStore } from "@fitz/storage";
import type { AgentRunRequest, Recipe, ResolvedAgentTopology } from "@fitz/protocol";
import type { AgentRunCoordinator } from "./agent-runs.js";
import type { AgentSafetyService } from "./agent-safety/index.js";
import { createAgentPlanTool } from "./agent-plan-tools.js";
import { createBrowserTool } from "./browser-tool.js";
import type { MediaJobCoordinator } from "./media-jobs.js";
import { createMediaTools } from "./media-tools.js";
import { executionClassForRoute } from "./route-context.js";
import { createSubagentTool, isDelegatedToolContext, subagentRouteBudget } from "./subagent-tools.js";
import { LOCAL_OWNER_ID } from "./user-route-resolver.js";

/** Display metadata for one Fitz-owned tool, as shown in the management UI. */
export interface CustomToolSummary {
  name: string;
  label: string;
  description: string;
}

/** The per-run context the runtime hands to the `customTools` hook. */
export type CustomToolContext = { cwd: string; runId?: string; request?: AgentRunRequest };

/** Everything `buildCustomToolDefinitions` needs to compose the tool set. */
export interface CustomToolDependencies {
  store: SqliteStore;
  safety: AgentSafetyService;
  mediaJobs?: MediaJobCoordinator;
  agentRuns?: AgentRunCoordinator;
  security?: SecurityService;
  loadedLocalTopology?: (recipe: Recipe) => ResolvedAgentTopology;
}

/**
 * Composes the custom tools for one agent run. This is the exact set the
 * runtime registers: the sandbox-backed Pi bash override and —
 * for non-delegated (root) runs — the plan, media, and subagent tools.
 */
export function buildCustomToolDefinitions(deps: CustomToolDependencies, context: CustomToolContext): ToolDefinition[] {
  const { store, safety, mediaJobs, agentRuns, security, loadedLocalTopology } = deps;
  const delegated = isDelegatedToolContext(store, context);
  const ownerUserId = (context.runId ? store.getAgentRun(context.runId)?.ownerUserId : undefined) ?? LOCAL_OWNER_ID;
  const parentRequest = context.request ?? (context.runId ? store.getAgentRunRequest(context.runId) : undefined);
  const parentRoute = parentRequest?.model ?? "default";
  const subagentBudget = subagentRouteBudget(store, ownerUserId, parentRoute, parentRequest?.effort ?? "normal", loadedLocalTopology);
  return [
    ...safety.createCustomTools()(context),
    ...(!delegated && parentRequest?.browserContext ? [createBrowserTool(parentRequest.browserContext)] : []),
    ...(!delegated ? [createAgentPlanTool({
      store,
      ...(parentRequest && subagentBudget ? { requiredWorkerRoutes: [...requiredInitialSubagentRoutes(parentRequest, subagentBudget)] } : {}),
    }, context)] : []),
    // Authenticated runs enforce the owner's media quota and route grants.
    // Explicit local auth-disabled mode has no user and follows the existing
    // administrator-diagnostic path used by the management media test.
    ...(!delegated && mediaJobs ? createMediaTools({ mediaJobs, store, ...(security ? { security } : {}) })(context) : []),
    ...(!delegated && subagentBudget && agentRuns ? [createSubagentTool({
      agentRuns,
      store,
      executionClass: executionClassForRoute(store, parentRoute, ownerUserId),
    }, context, subagentBudget)] : []),
  ];
}

/**
 * The full Fitz-owned tool inventory projected to display metadata. Uses a
 * representative root-agent context (not delegated, default route, normal
 * effort) so the list reflects the richest tool set a run gets.
 */
export function listCustomToolSummaries(deps: CustomToolDependencies): CustomToolSummary[] {
  const context: CustomToolContext = { cwd: "", request: { model: "default", effort: "normal", messages: [] } };
  return listFitzToolSummaries(buildCustomToolDefinitions(deps, context));
}

export function listFitzToolSummaries(tools: readonly ToolDefinition[]): CustomToolSummary[] {
  const runtimeTools = tools
    // `bash` is Pi's native tool definition with a Fitz safety backend. It is
    // not a second custom capability and must not appear twice in inventory.
    .filter((tool) => tool.name !== "bash")
    .map((tool) => ({ name: tool.name, label: tool.label, description: tool.description }));
  return [...FITZ_CORE_TOOL_SUMMARIES, ...runtimeTools];
}
