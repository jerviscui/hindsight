import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { basename, join } from "node:path";
import { tmpdir } from "node:os";

const originalEnv = { ...process.env };
const tempDirs: string[] = [];
const sessionFiles: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "smart-recall-test-"));
  tempDirs.push(dir);
  return dir;
}

function uniqueSession(host: "omp" | "codex"): string {
  const id = `test-${randomUUID()}`;
  sessionFiles.push(join(tmpdir(), `hindsight-${host}`, `${id}.root`));
  return id;
}

function clearHindsightEnv(): void {
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("HINDSIGHT_")) delete process.env[key];
  }
}

// Dynamic import is required here: config.ts captures HINDSIGHT_CONFIG at module load, so each
// test resets modules after pointing the config path at its isolated fixture.
async function loadConnect(raw: unknown) {
  clearHindsightEnv();
  const dir = tempDir();
  const file = join(dir, "coding-agent.json");
  writeFileSync(file, JSON.stringify(raw));
  process.env.HINDSIGHT_CONFIG = file;
  // config.ts captures CONFIG_PATH at module load, so every test gets a fresh module graph.
  vi.resetModules();
  const mod = await import("./recall");
  return mod.connect;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

beforeEach(() => {
  clearHindsightEnv();
});

afterEach(() => {
  vi.unstubAllGlobals();
  for (const file of sessionFiles.splice(0)) rmSync(file, { force: true });
});

afterAll(() => {
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("HINDSIGHT_")) delete process.env[key];
  }
  for (const [key, value] of Object.entries(originalEnv)) {
    if (key.startsWith("HINDSIGHT_") && value !== undefined) process.env[key] = value;
  }
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("recall.connect", () => {
  it("returns undefined when disabled", async () => {
    const connect = await loadConnect({ disabled: true, apiUrl: "http://hindsight.test" });
    expect(connect("omp", uniqueSession("omp"), tempDir())).toBeUndefined();
  });

  it("returns undefined when optInOnly does not approve the directory", async () => {
    const approved = tempDir();
    const connect = await loadConnect({
      apiUrl: "http://hindsight.test",
      bankId: "coding-agent::demo",
      optInOnly: true,
      optInPaths: [approved],
    });
    expect(connect("omp", uniqueSession("omp"), tempDir())).toBeUndefined();
  });

  it("returns the resolved config bits and preserves recall request options and tag precedence", async () => {
    const dir = tempDir();
    const project = basename(dir);
    const connect = await loadConnect({
      apiUrl: "http://hindsight.test/",
      apiToken: "super-secret-token",
      bankId: "coding-agent::demo",
      recallOptions: {
        types: ["world", "experience"],
        max_tokens: 321,
        budget: "mid",
        unknown_option: { keep: true },
        tags: ["must-be-overridden"],
        tags_match: "all",
        query: "must-not-replace-the-caller-query",
      },
      recallTags: ["project:{project}", "env:test"],
      recallTagsMatch: "any_strict",
      injectTimeoutMs: 2_000,
      writeTools: false,
      injectQueryStrip: ["^banner", "system-reminder"],
    });

    const memory = connect("omp", uniqueSession("omp"), dir);
    expect(memory).toBeDefined();
    expect(memory!.bankId).toBe("coding-agent::demo");
    expect(memory!.writeTools).toBe(false);
    expect(memory!.injectQueryStrip).toEqual(["^banner", "system-reminder"]);

    const fetchMock = vi.fn(
      async (_url: string | URL | Request, _init?: RequestInit): Promise<Response> =>
        jsonResponse({ results: [] })
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(memory!.recall("what did we decide?")).resolves.toEqual([]);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(
      "http://hindsight.test/v1/default/banks/coding-agent%3A%3Ademo/memories/recall"
    );
    expect(init?.method).toBe("POST");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer super-secret-token");

    const body = JSON.parse(String(init?.body));
    expect(body).toEqual({
      query: "what did we decide?",
      query_timestamp: expect.stringMatching(
        /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/
      ),
      types: ["world", "experience"],
      max_tokens: 321,
      budget: "mid",
      unknown_option: { keep: true },
      include: { entities: null },
      tags: [`project:${project}`, "env:test"],
      tags_match: "any_strict",
    });
  });

  it("exposes resolved displayInjection from coding-agent config and harness overrides", async () => {
    const dir = tempDir();
    const globalConnect = await loadConnect({
      apiUrl: "http://hindsight.test",
      bankId: "bank",
      displayInjection: "summary",
    });
    expect(globalConnect("omp", uniqueSession("omp"), dir)!.displayInjection).toBe("summary");

    const overrideConnect = await loadConnect({
      apiUrl: "http://hindsight.test",
      bankId: "bank",
      displayInjection: "summary",
      harnesses: {
        omp: { displayInjection: "full" },
        codex: { displayInjection: "off" },
      },
    });
    expect(overrideConnect("omp", uniqueSession("omp"), dir)!.displayInjection).toBe("full");
    expect(overrideConnect("codex", uniqueSession("codex"), dir)!.displayInjection).toBe("off");

    const defaultConnect = await loadConnect({ apiUrl: "http://hindsight.test", bankId: "bank" });
    expect(defaultConnect("omp", uniqueSession("omp"), dir)!.displayInjection).toBe("off");
  });

  it("keeps a recallOptions query_timestamp pinned ahead of the local clock", async () => {
    const connect = await loadConnect({
      apiUrl: "http://hindsight.test",
      apiToken: "token",
      bankId: "bank",
      recallOptions: { query_timestamp: "2020-01-01T00:00:00+00:00" },
    });
    const memory = connect("codex", uniqueSession("codex"), tempDir())!;
    const fetchMock = vi.fn(
      async (_url: string | URL | Request, _init?: RequestInit): Promise<Response> =>
        jsonResponse({ results: [] })
    );
    vi.stubGlobal("fetch", fetchMock);

    await memory.recall("q");
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body)).query_timestamp).toBe(
      "2020-01-01T00:00:00+00:00"
    );
  });

  it("returns [] on 404 and propagates request and parse errors", async () => {
    const connect = await loadConnect({
      apiUrl: "http://hindsight.test",
      apiToken: "token",
      bankId: "bank",
    });
    const memory = connect("omp", uniqueSession("omp"), tempDir())!;

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("not found", { status: 404 }))
    );
    await expect(memory.recall("q")).resolves.toEqual([]);

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("timed out");
      })
    );
    await expect(memory.recall("q")).rejects.toThrow("timed out");

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("not json", { status: 200 }))
    );
    await expect(memory.recall("q")).rejects.toThrow();
  });

  it("keeps only valid public hits and drops private server fields", async () => {
    const connect = await loadConnect({
      apiUrl: "http://hindsight.test",
      apiToken: "token",
      bankId: "bank",
    });
    const memory = connect("omp", uniqueSession("omp"), tempDir())!;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({
          results: [
            {
              id: "a",
              text: "  Fact A  ",
              type: "world",
              tags: ["x"],
              document_id: "doc",
              metadata: { secret: "private" },
              scores: { final: 0.9 },
              proof_count: 2,
            },
            { id: "e", text: "No tags is still public", type: "observation" },
            null,
            "not an object",
            { id: "", text: "missing id", type: "world", tags: [] },
            { id: "b", text: "   ", type: "world", tags: [] },
            { id: "c", text: "missing type", tags: [] },
            { id: "d", text: "bad tags", type: "world", tags: [1] },
            { id: "f", text: "tags not array", type: "world", tags: "x" },
          ],
        })
      )
    );

    await expect(memory.recall("q")).resolves.toEqual([
      { id: "a", text: "Fact A", type: "world", tags: ["x"] },
      { id: "e", text: "No tags is still public", type: "observation", tags: [] },
    ]);
  });

  it("builds a deterministic scopeKey from endpoint, bank and resolved filters without secrets", async () => {
    const dir = tempDir();
    const connectA = await loadConnect({
      apiUrl: "http://one.test",
      apiToken: "secret-a",
      bankId: "bank",
      recallTags: ["project:alpha", "env:test"],
    });
    const session = uniqueSession("omp");
    const first = connectA("omp", session, dir)!;
    const second = connectA("omp", session, dir)!;
    expect(first.scopeKey).toBe(second.scopeKey);
    expect(first.scopeKey).toContain("http://one.test");
    expect(first.scopeKey).toContain("bank");
    expect(first.scopeKey).toContain("project:alpha");
    expect(first.scopeKey).not.toContain("secret-a");

    const connectB = await loadConnect({
      apiUrl: "http://one.test",
      apiToken: "secret-b",
      bankId: "bank",
      recallTags: ["project:beta", "env:test"],
    });
    const differentFilter = connectB("omp", uniqueSession("omp"), dir)!;
    expect(differentFilter.scopeKey).not.toBe(first.scopeKey);
    expect(differentFilter.scopeKey).not.toContain("secret-b");

    const connectC = await loadConnect({
      apiUrl: "http://two.test",
      apiToken: "secret-c",
      bankId: "bank",
      recallTags: ["project:alpha", "env:test"],
    });
    const differentEndpoint = connectC("omp", uniqueSession("omp"), dir)!;
    expect(differentEndpoint.scopeKey).not.toBe(first.scopeKey);
  });

  it("fails closed when a configured project filter resolves to a missing value", async () => {
    const connect = await loadConnect({
      apiUrl: "http://hindsight.test",
      apiToken: "token",
      bankId: "bank",
      recallTags: ["{project}"],
    });
    // Root has no basename, so {project} resolves empty and the filter must not widen to the bank.
    expect(connect("omp", uniqueSession("omp"), "/")).toBeUndefined();
  });
});
