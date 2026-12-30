import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ToolSpec } from "../core/page-tools";
import {
  createOmpExtension,
  createOmpHooks,
  ompSessionFile,
  readOmpPastSession,
  toOmpTool,
} from "./omp-extension";

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function toolSpec(overrides: Partial<ToolSpec> = {}): ToolSpec {
  return {
    name: "hindsight_reflect",
    description: "reflect",
    inputSchema: { query: z.string() },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    handler: async () => ({ content: [{ type: "text", text: "recalled" }] }),
    ...overrides,
  };
}

function fakeCore(repo = "/repo") {
  let notify: ((title: string, message: string) => void) | undefined;
  let pastSource: ((id: string) => Promise<unknown[]>) | undefined;
  return {
    raise: (title: string, message: string) => notify?.(title, message),
    pastSource: () => pastSource,
    setNotifier: vi.fn((n: (title: string, message: string) => void) => (notify = n)),
    setPastSessionSource: vi.fn((f: (id: string) => Promise<unknown[]>) => (pastSource = f)),
    seedIfCold: vi.fn(async () => {}),
    onPrompt: vi.fn(async () => {}),
    getInjection: vi.fn(() => undefined as string | undefined),
    onTranscript: vi.fn(async () => {}),
    flush: vi.fn(async () => {}),
    onCompacted: vi.fn(),
    toolSpecs: (): ToolSpec[] => [
      toolSpec({
        handler: async () => ({ content: [{ type: "text", text: `bank of ${repo}` }] }),
      }),
    ],
  };
}

function fakeOmp() {
  const handlers: Record<string, (event: unknown, ctx: unknown) => unknown> = {};
  const tools: ReturnType<typeof toOmpTool>[] = [];
  return {
    handlers,
    tools,
    api: {
      on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => {
        handlers[event] = handler;
      },
      registerTool: (def: ReturnType<typeof toOmpTool>) => tools.push(def),
    },
  };
}

const mainCtx = (cwd: string, session: string, extra: Record<string, unknown> = {}) => ({
  cwd,
  agent: { kind: "main" as const },
  sessionManager: {
    getSessionId: () => session,
    getBranch: () => [],
  },
  ...extra,
});

const subCtx = (cwd: string, session: string) => ({
  ...mainCtx(cwd, session),
  agent: { kind: "sub" as const },
});

describe("OMP hooks", () => {
  it.each(["off", "summary", "full"] as const)("keeps model context intact with displayInjection=%s", async (mode) => {
    const core = fakeCore();
    const context = "private memory";
    core.getInjection.mockReturnValue(context);
    const notify = vi.fn();
    const hooks = createOmpHooks({ ...core, displayInjection: mode }, "omp", async () => {}, notify);
    const result = await hooks.beforeAgentStart(
      { type: "before_agent_start", reason: "prompt", prompt: "question", systemPrompt: [] }, "s"
    );
    expect(result?.message).toMatchObject({ content: context, display: mode === "full" });
    if (mode === "summary") {
      expect(notify).toHaveBeenCalledWith("Hindsight", "Coding Agent: injected 14 chars");
    } else expect(notify).not.toHaveBeenCalled();
  });

  it("awaits the main session start once, recalls each prompt, and injects a hidden message", async () => {
    let releaseStart = () => {};
    const startPromise = new Promise<void>((resolve) => {
      releaseStart = resolve;
    });
    const startSession = vi.fn(() => startPromise);
    const core = fakeCore();
    core.getInjection.mockReturnValue("<hindsight_memories>remember this</hindsight_memories>");
    const hooks = createOmpHooks(core as never, "omp", startSession);

    const pending = hooks.beforeAgentStart(
      { type: "before_agent_start", reason: "prompt", prompt: "  plan the change  ", systemPrompt: [] },
      "session-1"
    );
    await Promise.resolve();
    expect(core.onPrompt).not.toHaveBeenCalled();
    releaseStart();

    await expect(pending).resolves.toEqual({
      message: {
        customType: "hindsight",
        content: "<hindsight_memories>remember this</hindsight_memories>",
        display: false,
      },
    });
    expect(startSession).toHaveBeenCalledOnce();
    expect(core.onPrompt).toHaveBeenCalledWith("session-1", "plan the change");

    await hooks.beforeAgentStart(
      { type: "before_agent_start", reason: "prompt", prompt: "next", systemPrompt: [] },
      "session-1"
    );
    expect(startSession).toHaveBeenCalledOnce();
    expect(core.onPrompt).toHaveBeenLastCalledWith("session-1", "next");
  });

  it("normalizes the branch, resets on compact, and flushes on shutdown", async () => {
    const core = fakeCore();
    const hooks = createOmpHooks(core as never, "omp", async () => {});
    const message = (role: string, content: unknown, timestamp?: string) => ({
      type: "message",
      timestamp,
      message: { role, content },
    });

    await hooks.agentEnd(
      { type: "agent_end", messages: [] },
      "session-1",
      [
        { type: "session" },
        message("user", [{ type: "text", text: "alpha" }]),
        message(
          "assistant",
          [
            { type: "text", text: "noted" },
            { type: "toolCall", name: "read", arguments: { path: "README.md" } },
          ],
          "2026-10-01T00:00:00.000Z"
        ),
      ]
    );
    expect(core.onTranscript).toHaveBeenCalledWith(
      "session-1",
      [
        { role: "user", content: "alpha" },
        { role: "assistant", content: "noted", timestamp: "2026-10-01T00:00:00.000Z" },
        { role: "action", content: "read README.md", timestamp: "2026-10-01T00:00:00.000Z" },
      ],
      true
    );

    hooks.sessionCompact("session-1");
    expect(core.onCompacted).toHaveBeenCalledWith("session-1");
    await hooks.sessionShutdown();
    expect(core.flush).toHaveBeenCalledOnce();
  });
});

describe("OMP extension factory", () => {
  it("registers top-level tools at load without seeding, and seeds only the main session", async () => {
    const core = fakeCore("/repo");
    const omp = fakeOmp();
    createOmpExtension("omp", () => core as never)(omp.api as never);

    expect(omp.tools).toHaveLength(1);
    expect(core.seedIfCold).not.toHaveBeenCalled();

    omp.handlers.session_start({ type: "session_start" }, subCtx("/repo", "sub-1"));
    expect(core.seedIfCold).not.toHaveBeenCalled();

    omp.handlers.session_start({ type: "session_start" }, mainCtx("/repo", "main-1"));
    expect(core.seedIfCold).toHaveBeenCalledOnce();
  });

  it("skips automatic recall/retain/compaction for subagents and revive runs", async () => {
    const core = fakeCore("/repo");
    const omp = fakeOmp();
    createOmpExtension("omp", () => core as never)(omp.api as never);
    const main = mainCtx("/repo", "main-1");
    omp.handlers.session_start({}, main);

    await omp.handlers.before_agent_start(
      { type: "before_agent_start", reason: "revive", prompt: "", systemPrompt: [] },
      main
    );
    await omp.handlers.before_agent_start(
      { type: "before_agent_start", reason: "prompt", prompt: "hello", systemPrompt: [] },
      subCtx("/repo", "sub-1")
    );
    await omp.handlers.agent_end({ type: "agent_end", messages: [] }, subCtx("/repo", "sub-1"));
    omp.handlers.session_compact({}, subCtx("/repo", "sub-1"));
    expect(core.onPrompt).not.toHaveBeenCalled();
    expect(core.onTranscript).not.toHaveBeenCalled();
    expect(core.onCompacted).not.toHaveBeenCalled();

    await omp.handlers.before_agent_start(
      { type: "before_agent_start", reason: "prompt", prompt: "real", systemPrompt: [] },
      main
    );
    expect(core.onPrompt).toHaveBeenCalledExactlyOnceWith("main-1", "real");

    // Explicit tools still execute for a subagent, bound by its cwd.
    const result = await omp.tools[0].execute("call-1", { query: "x" }, undefined, undefined, subCtx("/repo", "sub-1"));
    expect(result.content).toEqual([{ type: "text", text: "bank of /repo" }]);
  });

  it("writes back only a terminal agent_end and reads the session branch", async () => {
    const core = fakeCore("/repo");
    const omp = fakeOmp();
    createOmpExtension("omp", () => core as never)(omp.api as never);
    const branch = [
      { type: "message", timestamp: "t1", message: { role: "user", content: [{ type: "text", text: "hi" }] } },
      { type: "message", timestamp: "t2", message: { role: "assistant", content: [{ type: "text", text: "yo" }] } },
    ];
    const ctx = mainCtx("/repo", "s-1", {
      sessionManager: { getSessionId: () => "s-1", getBranch: () => branch },
    });
    omp.handlers.session_start({}, ctx);

    await omp.handlers.agent_end(
      { type: "agent_end", messages: [], willContinue: true },
      ctx
    );
    await omp.handlers.agent_end(
      { type: "agent_end", messages: [], awaitingAsyncWork: true },
      ctx
    );
    expect(core.onTranscript).not.toHaveBeenCalled();

    await omp.handlers.agent_end({ type: "agent_end", messages: [] }, ctx);
    expect(core.onTranscript).toHaveBeenCalledOnce();
    expect(
      ((core.onTranscript.mock.calls as unknown[][])[0][1] as { content: string }[]).map(
        (t) => t.content
      )
    ).toEqual(["hi", "yo"]);
  });

  it("resets the live context on session_clear and flushes every workspace on shutdown", async () => {
    const cores = new Map<string, ReturnType<typeof fakeCore>>();
    const omp = fakeOmp();
    createOmpExtension("omp", (_h, dir) => {
      const core = fakeCore(dir);
      cores.set(dir, core);
      return core as never;
    })(omp.api as never);

    const a = mainCtx("/repo-a", "s-a");
    const b = mainCtx("/repo-b", "s-b");
    omp.handlers.session_start({}, a);
    omp.handlers.session_start({}, b);
    omp.handlers.session_clear({}, a);
    expect(cores.get("/repo-a")?.onCompacted).toHaveBeenCalledWith("s-a");

    await omp.handlers.session_shutdown({}, a);
    expect(cores.get("/repo-a")?.flush).toHaveBeenCalledOnce();
    expect(cores.get("/repo-b")?.flush).toHaveBeenCalledOnce();
  });

  it("wires the by-id past-session source into RuntimeCore", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hs-omp-past-"));
    dirs.push(dir);
    const sessionDir = join(dir, "--repo--");
    mkdirSync(sessionDir, { recursive: true });
    const sessionFile = join(sessionDir, "2026-12-25T00-00-00-000Z_s-past.jsonl");
    writeFileSync(
      sessionFile,
      [
        JSON.stringify({ type: "title", title: "Past" }),
        JSON.stringify({ type: "session", version: 3, id: "s-past", cwd: "/repo", timestamp: "t0" }),
        JSON.stringify({ type: "message", timestamp: "t1", message: { role: "user", content: [{ type: "text", text: "earlier" }] } }),
      ].join("\n") + "\n"
    );
    const core = fakeCore("/repo");
    const omp = fakeOmp();
    createOmpExtension("omp", () => core as never)(omp.api as never);
    omp.handlers.session_start(
      {},
      mainCtx("/repo", "s-now", {
        sessionManager: {
          getSessionId: () => "s-now",
          getBranch: () => [],
          getSessionFile: () => sessionFile,
        },
      })
    );

    const source = core.pastSource();
    expect(source).toBeTypeOf("function");
    expect(await source!("s-past")).toEqual([{ role: "user", content: "earlier", timestamp: "t1" }]);
  });
});

describe("OMP tool adapter", () => {
  it("uses a plain object parameter schema, essential load mode, and read/write approval", async () => {
    const read = toOmpTool(toolSpec());
    expect(read.name).toBe("hindsight_reflect");
    expect(read.loadMode).toBe("essential");
    expect(read.approval).toBe("read");
    expect(read.parameters.type).toBe("object");
    expect((read.parameters.properties as Record<string, unknown>).query).toBeDefined();
    expect((await read.execute("c", { query: "x" })).content[0].text).toBe("recalled");

    const write = toOmpTool(
      toolSpec({
        name: "hindsight_ingest_document",
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: false,
        },
      })
    );
    expect(write.approval).toBe("write");

    const disabled = toOmpTool(toolSpec(), () => undefined);
    expect((await disabled.execute("c", { query: "x" })).content[0].text).toContain("disabled");
  });
});

describe("OMP stored session lookup", () => {
  it("finds title-prefixed session files by id and refuses path traversal", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hs-omp-session-"));
    dirs.push(dir);
    const sessionDir = join(dir, "sessions", "--repo--");
    mkdirSync(sessionDir, { recursive: true });
    const file = join(sessionDir, "2026-12-25T00-00-00-000Z_s-1.jsonl");
    writeFileSync(
      file,
      [
        JSON.stringify({ type: "title", title: "T" }),
        JSON.stringify({ type: "session", id: "s-1", cwd: "/repo" }),
        JSON.stringify({ type: "message", timestamp: "t1", message: { role: "user", content: "hi" } }),
      ].join("\n") + "\n"
    );

    expect(ompSessionFile("s-1", [join(dir, "sessions")])).toBe(file);
    expect(ompSessionFile("../s-1", [join(dir, "sessions")])).toBeUndefined();
    expect(await readOmpPastSession("s-1", [join(dir, "sessions")])).toEqual([
      { role: "user", content: "hi", timestamp: "t1" },
    ]);
  });
});
