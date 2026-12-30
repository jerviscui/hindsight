/**
 * oh-my-pi (`omp`) extension adapter.
 *
 * OMP is a fork of pi and exposes the same persistent-extension lifecycle, so this adapter reuses
 * the shared RuntimeCore and the pi-family transcript normalizer. It is deliberately its own
 * entrypoint rather than `dist/pi.js` because OMP differs in the places that affect correctness:
 *
 * - extensions are rebound to every subagent session (`ctx.agent.kind`), so only the main agent may
 *   run automatic recall/retain/compaction — explicit tools stay available to subagents;
 * - `before_agent_start` fires with `reason: "prompt" | "revive"`, and only a prompt is a user turn;
 * - `agent_end` fires for paused loops too (`willContinue` / `awaitingAsyncWork`), so a transcript
 *   write-back waits for the terminal loop;
 * - tools are registered with OMP's approval tiers and its JSON-Schema parameter shape (a plain
 *   schema is accepted directly and kept top-level with `loadMode: "essential"`);
 * - OMP stores a title line before the `type:"session"` header, which the history reader accounts
 *   for and the by-id replay reader locates under `~/.omp/agent/sessions`.
 *
 * The memory behaviour itself stays in RuntimeCore; this file only adapts OMP's boundary.
 */
import { existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { TransportTurn } from "../core/chat";
import { diag } from "../core/diag";
import { resolveHostMemory } from "../core/host-client";
import { injectionNotice } from "../core/injection-display";
import type { ToolSpec } from "../core/page-tools";
import { RuntimeCore } from "../core/runtime";
import {
  type PiEntry,
  type PiMessage,
  readPiEntries,
  readPiMessages,
  readPiTranscript,
} from "../core/transcript-pi";

type JsonSchema = Record<string, unknown>;

interface OmpBeforeAgentStartEvent {
  type: "before_agent_start";
  reason: "prompt" | "revive";
  prompt: string;
  images?: unknown[];
  systemPrompt: string[];
}

interface OmpAgentEndEvent {
  type: "agent_end";
  messages: readonly PiMessage[];
  /** This is a paused model loop, not the run's final settle. */
  willContinue?: boolean;
  /** Background work may resume the session; do not treat this as final either. */
  awaitingAsyncWork?: boolean;
}

interface OmpNoticeLine {
  notify(message: string, type?: "info" | "warning" | "error"): void;
}

interface OmpSessionManagerLike {
  getSessionId(): string;
  /** OMP returns the branch synchronously; the Promise arm keeps compatibility with pi forks. */
  getBranch?(): readonly PiEntry[] | Promise<readonly PiEntry[]>;
  getSessionFile?(): string | undefined;
}

interface OmpAgentIdentity {
  kind?: "main" | "sub";
}

/** Only what this adapter reads; structural so the bundle needs no dependency on OMP's SDK. */
interface OmpContext {
  cwd?: string;
  hasUI?: boolean;
  ui?: Partial<OmpNoticeLine>;
  sessionManager?: OmpSessionManagerLike;
  agent?: OmpAgentIdentity;
}

interface OmpToolDefinition {
  name: string;
  label: string;
  description: string;
  parameters: JsonSchema;
  loadMode: "essential";
  approval: "read" | "write";
  execute(
    toolCallId: string,
    params: Record<string, unknown>,
    signal?: unknown,
    onUpdate?: unknown,
    ctx?: OmpContext
  ): Promise<{ content: { type: "text"; text: string }[]; details: unknown }>;
}

interface OmpExtensionAPI {
  on(event: "session_start", handler: (event: unknown, ctx: OmpContext) => void): void;
  on(
    event: "before_agent_start",
    handler: (
      event: OmpBeforeAgentStartEvent,
      ctx: OmpContext
    ) => Promise<{ message?: { customType: string; content: string; display: boolean } } | undefined> | void
  ): void;
  on(event: "agent_end", handler: (event: OmpAgentEndEvent, ctx: OmpContext) => Promise<void> | void): void;
  on(event: "session_compact", handler: (event: unknown, ctx: OmpContext) => void): void;
  /** OMP can clear the live model context without changing session identity. */
  on(event: "session_clear", handler: (event: unknown, ctx: OmpContext) => void): void;
  on(event: "session_shutdown", handler: () => Promise<void> | void): void;
  registerTool(definition: OmpToolDefinition): void;
}

export type OmpExtensionFactory = (pi: OmpExtensionAPI) => void;

/**
 * Adapt a shared ToolSpec to OMP's `registerTool` definition. OMP accepts a plain JSON Schema for
 * extension parameters (the same shape `z.toJSONSchema` produces for pi), validates it before
 * execution, and uses `approval` to gate the call. Hindsight's tools are the agent's primary memory
 * surface, so they stay top-level (`loadMode: "essential"`) rather than behind `xd://` discovery.
 */
export function toOmpTool(
  spec: ToolSpec,
  bind: (ctx: OmpContext | undefined) => ToolSpec | undefined = () => spec
): OmpToolDefinition {
  const parameters = z.toJSONSchema(z.object(spec.inputSchema)) as JsonSchema;
  return {
    name: spec.name,
    label: spec.name,
    description: spec.description,
    parameters,
    loadMode: "essential",
    approval: spec.annotations.readOnlyHint ? "read" : "write",
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const bound = bind(ctx);
      if (!bound) {
        return {
          content: [{ type: "text", text: "Hindsight memory is disabled for this workspace." }],
          details: null,
        };
      }
      const r = await bound.handler(params);
      const text = r.content?.map((c) => c.text).join("\n") || "";
      return { content: [{ type: "text", text }], details: null };
    },
  };
}

/**
 * OMP's event hooks around RuntimeCore. A workspace starts its cold seed lazily (main session only)
 * and the first prompt awaits it, preserving the SessionStart/initial-reflect ordering; subagents
 * never invoke these hooks.
 */
export function createOmpHooks(
  core: Pick<RuntimeCore, "onPrompt" | "getInjection" | "onTranscript" | "flush" | "onCompacted" | "displayInjection">,
  harness: string,
  startSession: () => Promise<void>,
  notify?: (title: string, message: string) => void
) {
  let sessionStartAwaited = false;
  return {
    async beforeAgentStart(
      event: OmpBeforeAgentStartEvent,
      sessionId: string
    ): Promise<{ message: { customType: string; content: string; display: boolean } } | undefined> {
      if (!sessionStartAwaited) {
        sessionStartAwaited = true;
        await startSession();
      }
      await core.onPrompt(sessionId, typeof event.prompt === "string" ? event.prompt.trim() : "");
      const injection = core.getInjection(sessionId);
      if (!injection) {
        diag(harness, "inject_empty", { session: sessionId });
        return undefined;
      }
      diag(harness, "inject_ok", { session: sessionId, chars: injection.length });
      const mode = core.displayInjection;
      if (mode === "summary") {
        const summary = injectionNotice(mode, injection, "Coding Agent");
        if (summary) notify?.("Hindsight", summary);
      }
      return { message: { customType: "hindsight", content: injection, display: mode === "full" } };
    },
    async agentEnd(
      event: OmpAgentEndEvent,
      sessionId: string,
      branch?: readonly PiEntry[]
    ): Promise<void> {
      const turns = branch ? readPiEntries(branch) : readPiMessages(event.messages);
      if (turns.length) await core.onTranscript(sessionId, turns, true);
    },
    sessionShutdown: () => core.flush(),
    sessionCompact: (sessionId: string) => core.onCompacted(sessionId),
  };
}

const MAX_HELD_NOTICES = 8;

/** Notices for OMP's UI line; held only until the first event gives us a ctx. */
function ompNotices() {
  let ui: OmpNoticeLine | undefined;
  let attached = false;
  const held: string[] = [];
  const show = (text: string) => {
    try {
      ui?.notify(text, "info");
    } catch {
      /* a broken notice line must not break the turn that raised the notice */
    }
  };
  return {
    notify(title: string, message: string): void {
      const text = `${title}: ${message}`;
      if (ui) show(text);
      else if (!attached && held.length < MAX_HELD_NOTICES) held.push(text);
    },
    attach(ctx: OmpContext | undefined): void {
      if (!ctx) return;
      attached = true;
      ui =
        ctx.hasUI !== false && typeof ctx.ui?.notify === "function"
          ? (ctx.ui as OmpNoticeLine)
          : undefined;
      for (const text of held.splice(0)) show(text);
    },
  };
}

/** Candidate sessions roots for OMP: the active profile dir (when exported) and the default one. */
export function ompSessionRoots(sessionFile?: string): string[] {
  const roots: string[] = [];
  if (sessionFile) {
    // <sessions>/<encoded-cwd>/<timestamp>_<id>.jsonl -> <sessions>
    const root = dirname(dirname(sessionFile));
    if (existsSync(root)) roots.push(root);
  }
  const profileDir = process.env.PI_CODING_AGENT_DIR;
  if (profileDir) roots.push(join(profileDir, "sessions"));
  roots.push(join(homedir(), ".omp", "agent", "sessions"));
  return [...new Set(roots)];
}

/**
 * Find a stored OMP session file by id. OMP names files `<timestamp>_<uuid>.jsonl` under one
 * encoded-cwd directory per project; the id is checked here only as a filename suffix and never
 * interpolated as a path, so an arbitrary cursor id cannot escape the sessions roots.
 */
export function ompSessionFile(
  sessionId: string,
  roots: readonly string[] = ompSessionRoots()
): string | undefined {
  const id = sessionId.trim();
  if (!id || id === "." || id === ".." || /[/\\\0]/.test(id)) return undefined;
  for (const root of roots) {
    let dirs: string[];
    try {
      dirs = readdirSync(root);
    } catch {
      continue;
    }
    for (const dir of dirs) {
      const dirPath = join(root, dir);
      let files: string[];
      try {
        if (!statSync(dirPath).isDirectory()) continue;
        files = readdirSync(dirPath);
      } catch {
        continue;
      }
      for (const name of files) {
        if (!name.endsWith(".jsonl")) continue;
        if (name !== `${id}.jsonl` && !name.endsWith(`_${id}.jsonl`)) continue;
        const file = join(dirPath, name);
        try {
          if (statSync(file).isFile()) return file;
        } catch {
          /* a disappearing/broken entry is not a session */
        }
      }
    }
  }
  return undefined;
}

/** Read a stored OMP session by id for orphan replay; missing/unreadable sessions yield no turns. */
export async function readOmpPastSession(
  sessionId: string,
  roots: readonly string[] = ompSessionRoots()
): Promise<TransportTurn[]> {
  const file = ompSessionFile(sessionId, roots);
  return file ? readPiTranscript(file) : [];
}

function createRuntime(harness: string, repoPath: string): RuntimeCore | undefined {
  const { cfg, bankId, client } = resolveHostMemory(harness, repoPath);
  if (cfg.disabled) return undefined;
  return new RuntimeCore(client, bankId, cfg, harness, repoPath);
}

interface OmpWorkspace {
  hooks: ReturnType<typeof createOmpHooks>;
  tools: ToolSpec[];
  notices: ReturnType<typeof ompNotices>;
  startSession(): Promise<void>;
}

/**
 * Build the default export for OMP. Config/bank resolution is per session cwd; tools are registered
 * once and rebound to the calling session's workspace. The launch directory's tools are registered
 * eagerly (so OMP's startup sees them) WITHOUT starting a seed or requiring a main-agent identity;
 * the main session_start/first prompt starts the seed, while subagent bindings only get tools.
 */
export function createOmpExtension(
  harness: string,
  makeRuntime: (harness: string, repoPath: string) => RuntimeCore | undefined = createRuntime
): OmpExtensionFactory {
  return (pi) => {
    const launchDir = process.cwd();
    const dirOf = (ctx: OmpContext | undefined) => ctx?.cwd || launchDir;
    let sessionFile: string | undefined;
    const workspaces = new Map<string, OmpWorkspace | null>();

    const workspaceFor = (dir: string): OmpWorkspace | undefined => {
      const cached = workspaces.get(dir);
      if (cached !== undefined) return cached ?? undefined;
      const core = makeRuntime(harness, dir);
      let ws: OmpWorkspace | null = null;
      if (core) {
        const notices = ompNotices();
        core.setNotifier(notices.notify);
        // Orphans replay through OMP's own stored session files (after a failed write-back).
        core.setPastSessionSource((id) => readOmpPastSession(id, ompSessionRoots(sessionFile)));
        let started: Promise<void> | undefined;
        const startSession = () => (started ??= core.seedIfCold(dir));
        ws = {
          hooks: createOmpHooks(core, harness, startSession, notices.notify),
          tools: core.toolSpecs(),
          notices,
          startSession,
        };
      }
      workspaces.set(dir, ws);
      return ws ?? undefined;
    };

    const isMain = (ctx: OmpContext | undefined) => ctx?.agent?.kind !== "sub";

    let toolsRegistered = false;
    const at = (ctx: OmpContext | undefined, startSession = false): OmpWorkspace | undefined => {
      const dir = dirOf(ctx);
      const ws = workspaceFor(dir);
      ws?.notices.attach(ctx);
      const file = ctx?.sessionManager?.getSessionFile?.();
      if (file) sessionFile = file;
      if (ws && !toolsRegistered) {
        toolsRegistered = true;
        for (const spec of ws.tools)
          pi.registerTool(
            toOmpTool(spec, (c) =>
              workspaceFor(dirOf(c))?.tools.find((t) => t.name === spec.name)
            )
          );
      }
      if (ws && startSession) void ws.startSession();
      return ws;
    };

    // Register the launch directory's tools before OMP builds its first tool snapshot, but never
    // seed from here: this factory also runs for subagent bindings, which must have no auto-seed.
    at(undefined, false);

    pi.on("session_start", (_event, ctx) => {
      at(ctx, isMain(ctx));
    });
    pi.on("before_agent_start", async (event, ctx) => {
      if (!isMain(ctx) || event.reason !== "prompt") return undefined;
      const ws = at(ctx, true);
      if (!ws) return undefined;
      return ws.hooks.beforeAgentStart(event, ctx.sessionManager?.getSessionId() ?? "");
    });
    pi.on("agent_end", async (event, ctx) => {
      if (!isMain(ctx) || event.willContinue || event.awaitingAsyncWork) return;
      const ws = at(ctx, true);
      const sessionId = ctx.sessionManager?.getSessionId();
      if (!ws || !sessionId) return;
      await ws.hooks.agentEnd(event, sessionId, await ctx.sessionManager?.getBranch?.());
    });
    pi.on("session_compact", (_event, ctx) => {
      if (!isMain(ctx)) return;
      const ws = at(ctx, true);
      const sessionId = ctx.sessionManager?.getSessionId();
      if (ws && sessionId) ws.hooks.sessionCompact(sessionId);
    });
    pi.on("session_clear", (_event, ctx) => {
      // Clearing removes the model-visible context, so the next prompt must re-inject memory just
      // like a compaction; write-back state intentionally stays on the same session.
      if (!isMain(ctx)) return;
      const ws = at(ctx, true);
      const sessionId = ctx.sessionManager?.getSessionId();
      if (ws && sessionId) ws.hooks.sessionCompact(sessionId);
    });
    pi.on("session_shutdown", async () => {
      await Promise.all([...workspaces.values()].map((ws) => ws?.hooks.sessionShutdown()));
    });
  };
}
