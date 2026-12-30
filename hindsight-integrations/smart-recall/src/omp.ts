/**
 * oh-my-pi (`omp`) extension for smart recall.
 *
 * OMP rebinds extensions to subagent sessions and fires `before_agent_start` for both user
 * prompts and paused-loop revives, so only main-agent prompt events reach the engine. Selection
 * uses OMP's native HTML form dialog when the host has a UI; otherwise no `choose` callback is
 * supplied and the engine never injects anything requiring confirmation.
 */
import { createHash } from "node:crypto";
import { injectionNotice } from "../../coding-agents/src/core/injection-display";
import { reset, run } from "./engine";
import type { Hit } from "./recall";

const CHOICE_FIELD = "smart_recall";
const MAX_DESCRIPTION = 140;
const MAX_META = 32;

interface OmpBeforeAgentStartEvent {
  type: "before_agent_start";
  reason: "prompt" | "revive";
  prompt: string;
}

interface OmpFormDialogResult {
  data: Record<string, string | number | string[]>;
  timedOut?: boolean;
}

interface OmpUI {
  formDialog?: (html: string, options?: unknown) => Promise<OmpFormDialogResult | undefined>;
  notify?: (message: string, type?: "info" | "warning" | "error") => void;
}

interface OmpContext {
  cwd?: string;
  hasUI?: boolean;
  ui?: OmpUI;
  sessionManager?: { getSessionId(): string };
  agent?: { kind?: "main" | "sub" };
}

interface OmpExtensionAPI {
  on(
    event: "before_agent_start",
    handler: (
      event: OmpBeforeAgentStartEvent,
      ctx: OmpContext
    ) => Promise<{ message: { customType: string; content: string; display: boolean } } | undefined> | void
  ): void;
  on(event: "session_compact" | "session_clear", handler: (event: unknown, ctx: OmpContext) => void): void;
}

export interface ChoiceForm {
  readonly field: string;
  readonly html: string;
  /**
   * Parse a submitted form dialog result into hit ids.
   * Cancel (undefined), timeout, and any unknown/submitted non-checkbox value (including the
   * form host's automatic "Other" free-text answer) are rejected.
   */
  parse(result: OmpFormDialogResult | undefined): string[] | undefined;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function shortText(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
}

function tokenFor(hit: Hit, index: number): string {
  const digest = createHash("sha256").update(`${index}\0${hit.id}\0${hit.text}`).digest("hex").slice(0, 12);
  return `r${index + 1}_${digest}`;
}

/** Build the checkbox form and its token-only parser; opaque values never reveal hit text or ids. */
export function createChoiceForm(rows: readonly Hit[]): ChoiceForm {
  const choices = rows.map((hit, index) => ({
    token: tokenFor(hit, index),
    id: hit.id,
  }));
  const labels = rows.map((hit, index) => {
    const token = choices[index]!.token;
    const description = escapeHtml(shortText(hit.text, MAX_DESCRIPTION) || "(no description)");
    const meta: string[] = [];
    const type = shortText(hit.type, MAX_META);
    if (type) meta.push(escapeHtml(type));
    for (const tag of hit.tags) {
      const value = shortText(tag, MAX_META);
      if (value) meta.push(`#${escapeHtml(value)}`);
    }
    const suffix = meta.length ? ` <em>${meta.join(" · ")}</em>` : "";
    return `<label><input type="checkbox" name="${CHOICE_FIELD}" value="${token}"> ${description}${suffix}</label>`;
  });
  const html = [
    "<form>",
    "<fieldset>",
    "<legend>选择要加入上下文的记忆</legend>",
    "<p>空格多选，回车提交；取消不记录选择。</p>",
    // Enter on an untouched OMP form submits the focused option. Default to no injection.
    `<label><input type="checkbox" name="${CHOICE_FIELD}" value="skip">全部跳过（优先于其他勾选）</label>`,
    ...labels,
    "</fieldset>",
    "</form>",
  ].join("");

  return {
    field: CHOICE_FIELD,
    html,
    parse(result) {
      if (!result || result.timedOut) return undefined;
      const raw = result.data?.[CHOICE_FIELD];
      const submitted =
        typeof raw === "string" ? [raw] : Array.isArray(raw) ? raw.filter((v): v is string => typeof v === "string") : [];
      if (!submitted.length || submitted.includes("skip")) return [];
      const picked = new Set(submitted);
      const ids: string[] = [];
      for (const choice of choices) {
        if (picked.has(choice.token) && !ids.includes(choice.id)) ids.push(choice.id);
      }
      return ids;
    },
  };
}

/** Default OMP extension entrypoint. */
export default function createOmpExtension(pi: OmpExtensionAPI): void {
  pi.on("before_agent_start", async (event, ctx) => {
    if (ctx?.agent?.kind === "sub" || event.reason !== "prompt") return undefined;

    const sessionId = ctx.sessionManager?.getSessionId() ?? "";
    const formDialog = ctx.hasUI === true ? ctx.ui?.formDialog : undefined;
    const ui = ctx.ui;
    const choose =
      formDialog && ui
        ? async (rows: Hit[]) => {
            const form = createChoiceForm(rows);
            return form.parse(await formDialog.call(ui, form.html));
          }
        : undefined;

    const result = await run({
      host: "omp",
      sessionId,
      cwd: ctx.cwd || process.cwd(),
      prompt: typeof event.prompt === "string" ? event.prompt : "",
      choose,
    });

    const full = result.displayInjection === "full" && !!result.context;
    const notice = injectionNotice(
      result.displayInjection,
      result.context,
      "Smart Recall",
      result.notice
    );
    if (!full && notice && ctx.hasUI !== false && typeof ctx.ui?.notify === "function") {
      ctx.ui.notify(notice, "info");
    }
    if (!result.context) return undefined;
    return {
      message: { customType: "hindsight", content: result.context, display: full },
    };
  });

  const onReset = (_event: unknown, ctx: OmpContext) => {
    if (ctx.agent?.kind === "sub") return;
    const sessionId = ctx.sessionManager?.getSessionId();
    if (sessionId) reset("omp", sessionId);
  };
  pi.on("session_compact", onReset);
  pi.on("session_clear", onReset);
}
