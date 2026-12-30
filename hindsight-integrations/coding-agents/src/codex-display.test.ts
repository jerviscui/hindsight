/**
 * Codex's UserPromptSubmit and SessionStart hooks surface injected context in systemMessage
 * according to CFG.displayInjection (default off), while leaving the model-facing
 * additionalContext and every other host's payload untouched.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runHook } from "./core/hook";
import { runSessionStartHook } from "./core/session-start";
import { readSessionCache, sessionCacheFile, writeSessionCache } from "./core/session-cache";
import type { RawConfig } from "./core/config";
import { HOOK_HARNESSES } from "./harness/hook-lifecycle";

let stdin = "";
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    readFileSync: (target: unknown, ...rest: unknown[]) =>
      target === 0 ? stdin : (actual.readFileSync as (...a: unknown[]) => unknown)(target, ...rest),
  };
});

let rawConfig: RawConfig = {};
vi.mock("./core/config", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./core/config")>();
  return {
    ...actual,
    loadConfig: () => actual.resolveConfig({ apiToken: "test-key", ...rawConfig }),
  };
});

const OBS_TAIL = "OBS_TAIL_ONLY_IN_MODEL_CONTEXT";
const OBSERVATION = `An observation. ${"x".repeat(180)} ${OBS_TAIL}`;

let root: string;
const cleanup: string[] = [];
const nextSession = (prefix: string) => {
  const id = `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  cleanup.push(sessionCacheFile("codex", id), sessionCacheFile("claude-code", id));
  return id;
};

const captured = async (run: () => Promise<void>): Promise<string> => {
  const write = vi.spyOn(process.stdout, "write").mockReturnValue(true);
  try {
    await run();
    return write.mock.calls.map((c) => String(c[0])).join("");
  } finally {
    write.mockRestore();
  }
};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "hs-codex-display-"));
  vi.stubEnv("HINDSIGHT_DIAG_FILE", join(root, "diag.log"));
});

afterEach(() => {
  for (const file of cleanup.splice(0)) rmSync(file, { force: true });
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

interface PromptOutput {
  systemMessage?: string;
  hookSpecificOutput: { hookEventName: string; additionalContext: string };
}

const runPrompt = async (
  displayInjection: RawConfig["displayInjection"],
  harness: "codex" | "claude-code" = "codex"
): Promise<PromptOutput> => {
  const sessionId = nextSession("prompt");
  rawConfig = {
    bankId: "bank-1",
    autoSeed: false,
    autoUpdate: false,
    autoInject: "recall",
    showHookNotices: true,
    pageRefreshEveryTurns: 2,
    ...(displayInjection ? { displayInjection } : {}),
  };
  stdin = JSON.stringify({
    session_id: sessionId,
    cwd: root,
    prompt: "what did we decide about retries?",
  });
  const client = {
    reflect: async () => "",
    listPages: async () => ({ items: [] }),
    searchPages: async () => [],
    recallObservations: async () => [OBSERVATION],
    pagesSupported: false,
  };
  const out = await captured(() => runHook(HOOK_HARNESSES[harness].prompt, () => client as never));
  return JSON.parse(out) as PromptOutput;
};

interface SessionOutput {
  systemMessage?: string;
  hookSpecificOutput: { hookEventName: string; additionalContext?: string };
}

const runSessionStart = async (
  displayInjection: RawConfig["displayInjection"],
  harness: "codex" | "claude-code" = "codex",
  source?: string,
  sessionId = nextSession("session")
): Promise<SessionOutput> => {
  rawConfig = {
    bankId: "bank-1",
    autoSeed: false,
    autoUpdate: false,
    ...(displayInjection ? { displayInjection } : {}),
  };
  stdin = JSON.stringify({ session_id: sessionId, cwd: root, ...(source ? { source } : {}) });
  const client = {
    listPages: async () => ({ items: [{ id: "p1", name: "Component map" }] }),
  };
  const out = await captured(() =>
    runSessionStartHook(HOOK_HARNESSES[harness].sessionStart, () => client as never)
  );
  return JSON.parse(out) as SessionOutput;
};

describe("Codex UserPromptSubmit displayInjection", () => {
  it("off/default keep the existing notice and model context unchanged", async () => {
    const off = await runPrompt("off");
    const defaulted = await runPrompt(undefined);

    expect(off.hookSpecificOutput.hookEventName).toBe("UserPromptSubmit");
    expect(off.hookSpecificOutput.additionalContext).toContain(OBS_TAIL);
    expect(off.systemMessage).toContain("goal: recall this repo's past decisions");
    expect(off.systemMessage).not.toContain(OBS_TAIL);
    expect(defaulted).toEqual(off);
  });

  it("summary appends the source and character count to the existing notice", async () => {
    const off = await runPrompt("off");
    const summary = await runPrompt("summary");

    expect(summary.hookSpecificOutput.additionalContext).toBe(
      off.hookSpecificOutput.additionalContext
    );
    expect(summary.systemMessage).toContain(off.systemMessage!);
    expect(summary.systemMessage).toContain(
      `Coding Agent: injected ${off.hookSpecificOutput.additionalContext.length} chars`
    );
    expect(summary.systemMessage).not.toContain(OBS_TAIL);
  });

  it("full appends the injected context while preserving the existing notice and field", async () => {
    const off = await runPrompt("off");
    const full = await runPrompt("full");

    expect(full.hookSpecificOutput.additionalContext).toBe(off.hookSpecificOutput.additionalContext);
    expect(full.systemMessage).toContain(off.systemMessage!);
    expect(full.systemMessage).toContain(off.hookSpecificOutput.additionalContext);
  });

  it("leaves non-Codex prompt hosts unchanged even in full mode", async () => {
    const claude = await runPrompt("full", "claude-code");

    expect(claude.hookSpecificOutput.additionalContext).toContain(OBS_TAIL);
    expect(claude.systemMessage).not.toContain(OBS_TAIL);
  });
});

describe("Codex SessionStart displayInjection", () => {
  it("off/default preserve the banner and model context", async () => {
    const off = await runSessionStart("off");
    const defaulted = await runSessionStart(undefined);

    expect(off.hookSpecificOutput.hookEventName).toBe("SessionStart");
    expect(off.systemMessage).toContain("Hindsight is tracking the decisions");
    expect(off.systemMessage).not.toContain("Coding Agent: injected");
    const context = off.hookSpecificOutput.additionalContext!;
    expect(context).toContain("<hindsight_pages>");
    expect(defaulted).toEqual(off);
  });

  it("summary preserves the banner and appends source + context length", async () => {
    const off = await runSessionStart("off");
    const context = off.hookSpecificOutput.additionalContext!;
    const summary = await runSessionStart("summary");

    expect(summary.hookSpecificOutput.additionalContext).toBe(context);
    expect(summary.systemMessage).toContain(off.systemMessage!);
    expect(summary.systemMessage).toContain(`Coding Agent: injected ${context.length} chars`);
    expect(summary.systemMessage).not.toContain("<hindsight_pages>");
  });

  it("full preserves the banner and appends the injected context", async () => {
    const off = await runSessionStart("off");
    const context = off.hookSpecificOutput.additionalContext!;
    const full = await runSessionStart("full");

    expect(full.hookSpecificOutput.additionalContext).toBe(context);
    expect(full.systemMessage).toContain(off.systemMessage!);
    expect(full.systemMessage).toContain(context);
  });

  it("applies to a compact-resume SessionStart and still resets the session cache", async () => {
    const sessionId = nextSession("compact");
    writeSessionCache(sessionCacheFile("codex", sessionId), { turns: 3 });
    const off = await runSessionStart("off");
    const context = off.hookSpecificOutput.additionalContext!;
    const resumed = await runSessionStart("full", "codex", "compact", sessionId);

    expect(resumed.hookSpecificOutput.additionalContext).toBe(context);
    expect(resumed.systemMessage).toContain("Hindsight is tracking the decisions");
    expect(resumed.systemMessage).toContain(context);
    expect(readSessionCache(sessionCacheFile("codex", sessionId)).turns).toBeUndefined();
  });

  it("leaves non-Codex session starts unchanged even in full mode", async () => {
    const claude = await runSessionStart("full", "claude-code");

    expect(claude).toEqual(await runSessionStart("off", "claude-code"));
    expect(claude.systemMessage).not.toContain("<hindsight_pages>");
    expect(claude.hookSpecificOutput.additionalContext).toContain("<hindsight_pages>");
  });
});
