import { spawnSync } from "node:child_process";
import { posix } from "node:path";

export interface RuntimeChatTemplateTarget { distribution: string; user?: string }

type RuntimeTextReader = (target: RuntimeChatTemplateTarget, path: string) => string | undefined;

/** Reads the effective template bundled with a runtime-resident model. Failure
 * is an intentional no-op: callers then preserve the model's own defaults. */
export function readRuntimeChatTemplate(
  target: RuntimeChatTemplateTarget,
  modelPath: string,
  readText: RuntimeTextReader = readRuntimeText,
): string | undefined {
  const standalone = readText(target, posix.join(modelPath, "chat_template.jinja"));
  if (standalone?.trim()) return standalone;
  const tokenizerConfig = readText(target, posix.join(modelPath, "tokenizer_config.json"));
  if (!tokenizerConfig) return undefined;
  try {
    const value = JSON.parse(tokenizerConfig) as { chat_template?: unknown };
    return selectChatTemplate(value.chat_template);
  } catch {
    return undefined;
  }
}

function selectChatTemplate(value: unknown): string | undefined {
  if (typeof value === "string" && value.trim()) return value;
  if (!Array.isArray(value)) return undefined;
  const entries = value.filter((entry): entry is { name?: string; template: string } => Boolean(
    entry && typeof entry === "object" && typeof (entry as { template?: unknown }).template === "string",
  ));
  return entries.find((entry) => entry.name === "default")?.template ?? entries[0]?.template;
}

function readRuntimeText(target: RuntimeChatTemplateTarget, path: string): string | undefined {
  if (process.platform !== "win32" || !posix.isAbsolute(path)) return undefined;
  const result = spawnSync("wsl.exe", ["-d", target.distribution, "-u", target.user ?? "root", "--", "cat", path], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 15_000,
    maxBuffer: 8 * 1024 * 1024,
  });
  return result.status === 0 && result.stdout ? result.stdout : undefined;
}
