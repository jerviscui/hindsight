import { invokeHook } from './hook-test-util';
import { afterEach, describe, expect, it, vi } from "vitest";
import { injectionNotice } from "../../coding-agents/src/core/injection-display";

const { run, reset } = vi.hoisted(() => ({ run: vi.fn(), reset: vi.fn() }));
vi.mock("./engine", () => ({ run, reset }));

async function runHook(result: Record<string, unknown>, event: Record<string, unknown> = {}) {
  run.mockResolvedValueOnce(result);
  return invokeHook(() => import('./codex-hook'), {
    session_id: 'session-1',
    hook_event_name: 'UserPromptSubmit',
    prompt: 'recall: deploy',
    cwd: '/repo',
    ...event,
  });
}

afterEach(() => {
  run.mockReset();
  reset.mockReset();
});

describe("Codex hook displayInjection", () => {
  it("keeps existing notices and approved context when off", async () => {
    const out = await runHook({
      context: "APPROVED CONTEXT",
      displayInjection: "off",
      notice: "Selected 1 of 2 memories.",
    });
    expect(out).toEqual({
      systemMessage: "Selected 1 of 2 memories.",
      hookSpecificOutput: {
        hookEventName: "UserPromptSubmit",
        additionalContext: "APPROVED CONTEXT",
      },
    });
  });

  it("uses shared summary and full display in systemMessage without changing additionalContext", async () => {
    for (const displayInjection of ["summary", "full"] as const) {
      const out = await runHook({ context: "APPROVED CONTEXT", displayInjection });
      expect(out.systemMessage).toBe(
        injectionNotice(displayInjection, "APPROVED CONTEXT", "Smart Recall")
      );
      expect(out.hookSpecificOutput).toEqual({
        hookEventName: "UserPromptSubmit",
        additionalContext: "APPROVED CONTEXT",
      });
    }
  });

  it("keeps notice-only and empty results unchanged", async () => {
    expect(await runHook({ notice: "没有匹配的记忆。" })).toEqual({
      systemMessage: "没有匹配的记忆。",
    });
    expect(await runHook({})).toEqual({});
  });
});
