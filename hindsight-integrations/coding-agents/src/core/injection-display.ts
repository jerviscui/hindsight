import type { Config } from "./config";

/** User-visible only. Never rewrite the context sent to the model. */
export function injectionNotice(
  mode: Config["displayInjection"] | undefined,
  context: string | undefined,
  source: "Coding Agent" | "Smart Recall",
  notice?: string
): string | undefined {
  if (!context || (mode !== "summary" && mode !== "full")) return notice;
  const text = mode === "full" ? context : `${source}: injected ${context.length} chars`;
  return notice ? `${notice}\n${text}` : text;
}
