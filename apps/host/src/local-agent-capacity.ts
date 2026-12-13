import { LOCAL_MAX_CONCURRENT_AGENTS, type Recipe } from "@fitz/protocol";

/** Host-wide local inference capacity. The scheduler has three GPU lanes, but
 * an engine-specific hard limit may cap a recipe below that ceiling. */
export function withLocalAgentCapacity(recipe: Recipe): Recipe {
  if (!recipe.capabilities.chatCompletions || !recipe.capabilities.toolCalls) return recipe;
  const normalized = {
    ...recipe,
    capabilities: { ...recipe.capabilities, maxConcurrentGenerations: LOCAL_MAX_CONCURRENT_AGENTS },
  };
  if (normalized.adapter !== "openai-managed" || !Array.isArray(normalized.configuration.args)) return normalized;
  const args = normalized.configuration.args.filter((argument): argument is string => typeof argument === "string");
  if (normalized.playbookId === "crit") {
    // crit holds every request it admits in the engine at once; cap it at the
    // host lane so one main agent and its workers share the engine's KV pool.
    return { ...normalized, configuration: { ...normalized.configuration, args: withOption(args, "--max-concurrency", LOCAL_MAX_CONCURRENT_AGENTS) } };
  }
  return normalized;
}

function withOption(args: string[], option: string, value: string | number): string[] {
  const next = [...args];
  const index = next.findIndex((argument) => argument === option || argument.startsWith(`${option}=`));
  if (index < 0) return [...next, option, String(value)];
  if (next[index]!.includes("=")) next[index] = `${option}=${value}`;
  else if (index + 1 < next.length) next[index + 1] = String(value);
  else next.push(String(value));
  return next;
}
