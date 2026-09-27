import type { AgentEffort } from "./agent.js";

export interface ChatTemplateEffortControl {
  field: string;
  values: Readonly<Record<AgentEffort, string>>;
}

/** Exact Jinja arguments understood by one model's effective chat template. */
export interface ChatTemplateReasoningControls {
  effort?: ChatTemplateEffortControl;
  enabled?: string;
  preserve?: string;
  budget?: string;
}

interface EffortConvention {
  field: string;
}

const EFFORT_CONVENTIONS: readonly EffortConvention[] = [
  { field: "reasoning_effort" },
  { field: "thinking_effort" },
];

const ENABLED_FIELDS = ["enable_thinking", "thinking_enabled"] as const;
const PRESERVE_FIELDS = ["preserve_thinking", "preserve_reasoning"] as const;
const BUDGET_FIELDS = ["thinking_budget", "reasoning_budget"] as const;
const SEMANTIC_EFFORT_VALUES = new Set(["minimal", "low", "light", "medium", "normal", "high", "xhigh", "max"]);

/**
 * Detects only registered Jinja argument conventions. Unknown templates return
 * no controls, which deliberately leaves every model-owned default untouched.
 */
export function detectChatTemplateReasoningControls(template: string | undefined): ChatTemplateReasoningControls | undefined {
  if (!template?.trim()) return undefined;
  const statements = jinjaStatements(template);
  const source = statements.join("\n");
  const effortConvention = EFFORT_CONVENTIONS.find(({ field }) => hasIdentifier(source, field));
  const effort = effortConvention ? resolveEffortControl(statements, effortConvention) : undefined;
  const enabled = ENABLED_FIELDS.find((field) => hasIdentifier(source, field));
  const preserve = PRESERVE_FIELDS.find((field) => hasIdentifier(source, field));
  const budget = BUDGET_FIELDS.find((field) => hasIdentifier(source, field));
  if (!effort && !enabled && !preserve && !budget) return undefined;
  return {
    ...(effort ? { effort } : {}),
    ...(enabled ? { enabled } : {}),
    ...(preserve ? { preserve } : {}),
    ...(budget ? { budget } : {}),
  };
}

function resolveEffortControl(statements: readonly string[], convention: EffortConvention): ChatTemplateEffortControl | undefined {
  const aliases = new Set([convention.field]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const statement of statements) {
      const assignment = statement.match(/\bset\s+([A-Za-z_][A-Za-z0-9_]*)\s*=([\s\S]*)/);
      if (!assignment || ![...aliases].some((alias) => hasIdentifier(assignment[2] ?? "", alias))) continue;
      if (!aliases.has(assignment[1]!)) { aliases.add(assignment[1]!); changed = true; }
    }
  }
  const related = statements.filter((statement) => [...aliases].some((alias) => hasIdentifier(statement, alias)));
  const declared = new Set(related.flatMap((statement) => [...statement.matchAll(/(['"])([^'"]+)\1/g)].map((match) => match[2]!))
    .filter((value) => SEMANTIC_EFFORT_VALUES.has(value)));
  if (declared.size === 0) return undefined;
  const light = firstDeclared(declared, ["low", "light", "minimal"]);
  const normal = firstDeclared(declared, ["medium", "normal"]);
  const high = firstDeclared(declared, ["high", "xhigh", "max"]);
  // A partial enum is ambiguous. Omitting this control preserves the template's default.
  return light && normal && high ? { field: convention.field, values: { light, normal, high } } : undefined;
}

function firstDeclared(values: ReadonlySet<string>, preferences: readonly string[]): string | undefined {
  return preferences.find((value) => values.has(value));
}

function jinjaStatements(template: string): string[] {
  const withoutComments = template.replace(/\{#[\s\S]*?#\}/g, "");
  return [...withoutComments.matchAll(/\{%([\s\S]*?)%\}|\{\{([\s\S]*?)\}\}/g)]
    .map((match) => (match[1] ?? match[2] ?? "").trim())
    .filter(Boolean);
}

function hasIdentifier(source: string, identifier: string): boolean {
  return new RegExp(`(^|[^A-Za-z0-9_])${identifier}([^A-Za-z0-9_]|$)`).test(withoutStringLiterals(source));
}

function withoutStringLiterals(source: string): string {
  let result = "";
  let quote: "'" | '"' | undefined;
  let escaped = false;

  for (const character of source) {
    if (quote) {
      result += " ";
      if (escaped) {
        escaped = false;
      } else if (character === "\\") {
        escaped = true;
      } else if (character === quote) {
        quote = undefined;
      }
      continue;
    }

    if (character === "'" || character === '"') {
      quote = character;
      result += " ";
    } else {
      result += character;
    }
  }

  return result;
}
