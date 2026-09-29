import type { SubagentRouteBudget } from "@fitz/agent-pi";
import type { AgentEffort } from "@fitz/protocol";

export const CLOUD_SUBAGENT_EFFORT_BUDGETS: Readonly<Record<AgentEffort, Readonly<Record<"fast" | "smart", SubagentRouteBudget>>>> = {
  light: {
    fast: { default: 0, fast: 0, smart: 0 },
    smart: { default: 0, fast: 0, smart: 0 },
  },
  normal: {
    fast: { default: 0, fast: 3, smart: 0 },
    smart: { default: 0, fast: 3, smart: 0 },
  },
  high: {
    fast: { default: 0, fast: 6, smart: 0 },
    smart: { default: 0, fast: 6, smart: 2 },
  },
};

export function localWorkerBudget(effort: AgentEffort, configuredWorkers: number): number {
  if (effort === "light") return 0;
  if (effort === "normal") return Math.min(1, configuredWorkers);
  return configuredWorkers;
}
