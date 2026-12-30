import { Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { injectionNotice } from "../../coding-agents/src/core/injection-display";

const { run, reset } = vi.hoisted(() => ({ run: vi.fn(), reset: vi.fn() }));
vi.mock("./engine", () => ({ run, reset }));

const stdinDescriptor = Object.getOwnPropertyDescriptor(process, "stdin");

function stdinFrom(text: string): Readable {
  const stream = new Readable({ read() {} });
  stream.push(text);
  stream.push(null);
  return stream;
}

async function runHook(result: Record<string, unknown>, event: Record<string, unknown> = {}) {
  run.mockResolvedValueOnce(result);
  const writes: string[] = [];
  Object.defineProperty(process, "stdin", {
    configurable: true,
    value: stdinFrom(
      JSON.stringify({
        session_id: "session-1",
        hook_event_name: "UserPromptSubmit",
        prompt: "recall: deploy",
        cwd: "/repo",
        ...event,
      })
    ),
  });
  const write = vi.spyOn(process.stdout, "write").mockImplementation(((
    chunk: string | Uint8Array
  ) => {
    writes.push(String(chunk));
    return true;
  }) as typeof process.stdout.write);
  try {
    vi.resetModules();
    // The hook is a top-level stdin-reading script, so each case needs a fresh module graph.
    await import("./codex-hook");
  } finally {
    write.mockRestore();
    if (stdinDescriptor) Object.defineProperty(process, "stdin", stdinDescriptor);
    else Reflect.deleteProperty(process, "stdin");
  }
  return JSON.parse(writes.join(""));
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
    expect(await runHook({ notice: "Hindsight：找到 2 条候选记忆，未注入。" })).toEqual({
      systemMessage: "Hindsight：找到 2 条候选记忆，未注入。",
    });
    expect(await runHook({})).toEqual({});
  });
});
