/** Only the renderer's two opaque native surfaces cross the Electron bridge. */
export interface NativeThemeColors { windowBackground: string; browserBackground: string }

export function parseNativeThemeColors(value: unknown): NativeThemeColors | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const colors = value as Record<string, unknown>;
  if (typeof colors.windowBackground !== "string" || typeof colors.browserBackground !== "string") return undefined;
  if (![colors.windowBackground, colors.browserBackground].every(color => /^#[0-9a-f]{6}$/i.test(color))) return undefined;
  return { windowBackground: colors.windowBackground, browserBackground: colors.browserBackground };
}
