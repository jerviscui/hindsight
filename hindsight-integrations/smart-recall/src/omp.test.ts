import { beforeEach, describe, expect, it, vi } from "vitest";
import { injectionNotice } from "../../coding-agents/src/core/injection-display";
import type { Hit } from "./recall";

const { run, reset } = vi.hoisted(() => ({ run: vi.fn(), reset: vi.fn() }));
vi.mock("./engine", () => ({ run, reset }));

import createOmpExtension, { createChoiceForm } from "./omp";

const rows: Hit[] = [
  { id: "hit-1", text: 'Deploy uses <script>alert("x")</script> & retries', type: "decision", tags: ["ops<tag>", 'quote"tag'] },
  { id: "hit-2", text: "Prefer sqlite for local dev", type: "fact", tags: ["storage"] },
  { id: "hit-3", text: "Run the linter before committing", type: "rule", tags: [] },
];

function tokensFrom(html: string): { field: string; tokens: string[] } {
  const matches = [...html.matchAll(/<input type="checkbox" name="([^"]+)" value="([^"]+)">/g)];
  return {
    field: matches[0]?.[1] ?? "",
    tokens: matches.map((m) => m[2]!),
  };
}

function fakeOmp() {
  const handlers: Record<string, (event: unknown, ctx: unknown) => unknown> = {};
  return {
    handlers,
    api: {
      on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => {
        handlers[event] = handler;
      },
    } as never,
  };
}

const mainCtx = (extra: Record<string, unknown> = {}) => ({
  cwd: "/repo",
  agent: { kind: "main" as const },
  sessionManager: { getSessionId: () => "session-1" },
  ...extra,
});

const promptEvent = (prompt = "recall: deploy details") => ({
  type: "before_agent_start" as const,
  reason: "prompt" as const,
  prompt,
});

beforeEach(() => {
  run.mockReset();
  reset.mockReset();
});

describe("choice form helper", () => {
  it("escapes untrusted text, truncates long descriptions, and shows type and tags", () => {
    const long = `${"x".repeat(300)}<b>tail</b>`;
    const form = createChoiceForm([
      { id: "long", text: long, type: "note<script>", tags: ["a&b", "<img src=x onerror=1>"] },
    ]);

    expect(form.html).not.toContain("<script>");
    expect(form.html).not.toContain("<img");
    expect(form.html).not.toContain(long);
    expect(form.html).not.toContain("<b>tail</b>");
    expect(form.html).toContain("&lt;script&gt;");
    expect(form.html).toContain("&lt;img src=x onerror=1&gt;");
    expect(form.html).toContain("note&lt;script&gt;");
    expect(form.html).toContain("#a&amp;b");
    expect(form.html).toContain("…");
  });

  it("uses opaque checkbox tokens and parses only submitted checkbox ids", () => {
    const form = createChoiceForm(rows);
    const { field, tokens: [skip, ...tokens] } = tokensFrom(form.html);
    expect(form.parse({ data: { [field]: [skip!, tokens[0]!] } })).toEqual([]);

    expect(field).toBe(form.field);
    expect(tokens).toHaveLength(rows.length);
    for (const [index, token] of tokens.entries()) {
      expect(token).not.toContain(rows[index]!.id);
      expect(token).not.toContain(rows[index]!.text);
    }
    expect(form.html).not.toContain(rows[0]!.text);
    expect(form.html).toContain("Deploy uses &lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; retries");
    expect(form.html).toContain("ops&lt;tag&gt;");
    expect(form.html).toContain("#quote&quot;tag");

    // Submitted order is normalized to row order; the host's free-text "Other" value and
    // anything that is not one of our checkbox tokens are ignored.
    expect(
      form.parse({
        data: {
          [field]: [tokens[1]!, "a custom Other answer", rows[0]!.id, tokens[0]!, tokens[0]!],
        },
      })
    ).toEqual(["hit-1", "hit-2"]);

    // A single checkbox submission arrives as a bare string, not an array.
    expect(form.parse({ data: { [field]: tokens[2]! } })).toEqual(["hit-3"]);
    expect(form.parse({ data: { [field]: ["not-a-token"] } })).toEqual([]);
  });

  it("treats cancel and timeout as undefined, and an empty submission as explicit skip", () => {
    const form = createChoiceForm(rows);
    expect(form.parse(undefined)).toBeUndefined();
    expect(form.parse({ data: { [form.field]: ["ignored"] }, timedOut: true })).toBeUndefined();
    expect(form.parse({ data: { [form.field]: [] } })).toEqual([]);
    expect(form.parse({ data: {} })).toEqual([]);
  });
});

describe("OMP extension", () => {
  it("runs main prompts with a formDialog-backed choose and injects only approved context", async () => {
    const formDialog = vi.fn(async (html: string) => {
      const { field, tokens } = tokensFrom(html);
      return { data: { [field]: [tokens[2]!, "Other free text"] } };
    });
    const notify = vi.fn();
    const { api, handlers } = fakeOmp();
    createOmpExtension(api);
    run.mockResolvedValue({ context: "APPROVED CONTEXT", notice: "Selected 1 of 3 memories." });

    const result = await handlers.before_agent_start!(
      promptEvent("  recall: deploy details  "),
      mainCtx({ hasUI: true, ui: { formDialog, notify } })
    );

    expect(run).toHaveBeenCalledOnce();
    const input = run.mock.calls[0]![0];
    expect(input).toMatchObject({
      host: "omp",
      sessionId: "session-1",
      cwd: "/repo",
      prompt: "  recall: deploy details  ",
    });
    expect(typeof input.choose).toBe("function");

    await expect(input.choose(rows)).resolves.toEqual(["hit-2"]);
    expect(formDialog).toHaveBeenCalledOnce();
    expect(formDialog.mock.calls[0]).toHaveLength(1);
    expect(notify).toHaveBeenCalledWith("Selected 1 of 3 memories.", "info");
    expect(result).toEqual({
      message: { customType: "hindsight", content: "APPROVED CONTEXT", display: false },
    });
  });

  it("returns undefined from choose on cancel or timeout", async () => {
    const formDialog = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce({ data: {}, timedOut: true });
    const { api, handlers } = fakeOmp();
    createOmpExtension(api);
    run.mockImplementation(async (input: { choose?: (rows: Hit[]) => Promise<string[] | undefined> }) => {
      expect(await input.choose!(rows)).toBeUndefined();
      expect(await input.choose!(rows)).toBeUndefined();
      return {};
    });

    const result = await handlers.before_agent_start!(
      promptEvent(),
      mainCtx({ hasUI: true, ui: { formDialog } })
    );

    expect(formDialog).toHaveBeenCalledTimes(2);
    expect(result).toBeUndefined();
  });

  it("does not expose a chooser when the host has no UI", async () => {
    const formDialog = vi.fn();
    const { api, handlers } = fakeOmp();
    createOmpExtension(api);
    run.mockResolvedValue({});

    await handlers.before_agent_start!(promptEvent(), mainCtx({ hasUI: false, ui: { formDialog } }));
    await handlers.before_agent_start!(promptEvent(), {
      cwd: "/repo",
      agent: { kind: "main" as const },
      sessionManager: { getSessionId: () => "session-1" },
    });

    expect(formDialog).not.toHaveBeenCalled();
    for (const call of run.mock.calls) expect(call[0].choose).toBeUndefined();
  });

  it("ignores subagents and revive events", async () => {
    const formDialog = vi.fn();
    const { api, handlers } = fakeOmp();
    createOmpExtension(api);

    await handlers.before_agent_start!(
      promptEvent(),
      mainCtx({ agent: { kind: "sub" }, hasUI: true, ui: { formDialog } })
    );
    await handlers.before_agent_start!(
      { ...promptEvent(), reason: "revive" },
      mainCtx({ hasUI: true, ui: { formDialog } })
    );

    expect(run).not.toHaveBeenCalled();
    expect(formDialog).not.toHaveBeenCalled();
  });

  it("notifies a summary notice while keeping the model message hidden", async () => {
    const notify = vi.fn();
    const { api, handlers } = fakeOmp();
    createOmpExtension(api);
    run.mockResolvedValue({
      context: "APPROVED CONTEXT",
      displayInjection: "summary",
      notice: "Selected 1 of 2 memories.",
    });

    const result = await handlers.before_agent_start!(
      promptEvent(),
      mainCtx({ hasUI: true, ui: { notify } })
    );

    expect(notify).toHaveBeenCalledWith(
      injectionNotice("summary", "APPROVED CONTEXT", "Smart Recall", "Selected 1 of 2 memories."),
      "info"
    );
    expect(result).toEqual({
      message: { customType: "hindsight", content: "APPROVED CONTEXT", display: false },
    });
  });

  it("displays full context natively without an extra notify", async () => {
    const notify = vi.fn();
    const { api, handlers } = fakeOmp();
    createOmpExtension(api);
    run.mockResolvedValue({ context: "APPROVED CONTEXT", displayInjection: "full" });

    const result = await handlers.before_agent_start!(
      promptEvent(),
      mainCtx({ hasUI: true, ui: { notify } })
    );

    expect(notify).not.toHaveBeenCalled();
    expect(result).toEqual({
      message: { customType: "hindsight", content: "APPROVED CONTEXT", display: true },
    });
  });

  it("keeps existing notices and hidden context when displayInjection is off", async () => {
    const notify = vi.fn();
    const { api, handlers } = fakeOmp();
    createOmpExtension(api);
    run.mockResolvedValue({
      context: "APPROVED CONTEXT",
      displayInjection: "off",
      notice: "Selected 1 of 2 memories.",
    });

    const result = await handlers.before_agent_start!(
      promptEvent(),
      mainCtx({ hasUI: true, ui: { notify } })
    );

    expect(notify).toHaveBeenCalledWith("Selected 1 of 2 memories.", "info");
    expect(result).toEqual({
      message: { customType: "hindsight", content: "APPROVED CONTEXT", display: false },
    });
  });

  it("shows notices via UI without returning them as model context, and resets on compact/clear", async () => {
    const notify = vi.fn();
    const { api, handlers } = fakeOmp();
    createOmpExtension(api);
    run.mockResolvedValue({ notice: "No memory selected." });

    const result = await handlers.before_agent_start!(
      promptEvent(),
      mainCtx({ hasUI: true, ui: { notify } })
    );
    expect(result).toBeUndefined();
    expect(notify).toHaveBeenCalledWith("No memory selected.", "info");

    handlers.session_compact!({}, mainCtx());
    handlers.session_clear!({}, mainCtx());
    handlers.session_compact!({}, mainCtx({ agent: { kind: "sub" } }));
    handlers.session_clear!({}, mainCtx({ agent: { kind: "sub" } }));

    expect(reset).toHaveBeenCalledTimes(2);
    expect(reset).toHaveBeenNthCalledWith(1, "omp", "session-1");
    expect(reset).toHaveBeenNthCalledWith(2, "omp", "session-1");
  });
});
