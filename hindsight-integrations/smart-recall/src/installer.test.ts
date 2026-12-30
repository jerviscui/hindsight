import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { manage } from "./installer";

type Action = "install" | "update" | "status" | "uninstall";
type Target = "omp" | "codex" | "all";
interface Fixture { home: string; dist: string; coding: string; recall: string; stagedOmp: string; stagedCodex: string; shim: string; hooks: string }
interface Coding { harnesses: Record<string, Record<string, unknown>>; [key: string]: unknown }
interface Recall { enabled?: boolean; harnesses?: Record<string, Record<string, unknown>>; [key: string]: unknown }
interface Hooks { hooks?: Record<string, { hooks?: { command?: unknown }[] }[]>; [key: string]: unknown }
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const write = (p: string, s: string) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, s); };
const readJson = <T>(p: string): T => JSON.parse(readFileSync(p, "utf8")) as T;
const writeJson = (p: string, v: unknown) => write(p, JSON.stringify(v));
function fixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), "sr-install-")), home = join(root, "home"), dist = join(root, "dist");
  roots.push(root); mkdirSync(home, { recursive: true });
  write(join(dist, "omp.js"), "omp-v1"); write(join(dist, "codex-hook.js"), "codex-v1");
  const hs = join(home, ".hindsight"), ext = join(home, ".omp", "agent", "extensions");
  return { home, dist, coding: join(hs, "coding-agent.json"), recall: join(hs, "smart-recall.json"),
    stagedOmp: join(hs, "smart-recall", "dist", "omp.js"), stagedCodex: join(hs, "smart-recall", "dist", "codex-hook.js"),
    shim: join(ext, "hindsight-smart-recall.js"), hooks: join(home, ".codex", "hooks.json") };
}
const run = (f: Fixture, action: Action, target: Target, confirm: (hosts: string[]) => Promise<boolean> = async () => true) =>
  manage({ home: f.home, dist: f.dist, action, target, confirm });
function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string) => {
    if (!existsSync(d)) return;
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      e.isDirectory() ? walk(p) : (out[relative(dir, p)] = readFileSync(p, "utf8"));
    }
  };
  walk(dir); return out;
}
const outsideRuntime = (files: Record<string, string>) => Object.fromEntries(Object.entries(files).filter(([p]) =>
  !p.replace(/\\/g, "/").startsWith(".hindsight/smart-recall/dist/")));
const commands = (doc: Hooks, event: string): string[] => (doc.hooks?.[event] ?? []).flatMap((g) => g.hooks ?? [])
  .map((h) => h.command).filter((c): c is string => typeof c === "string");
const ours = (c: string) => c.includes("smart-recall") && c.includes("codex-hook.js");
describe("smart-recall installer", () => {
  it("installs both hosts, preserves settings/hooks, repeats safely, and selectively restores autoInject", async () => {
    const f = fixture();
    const originalCoding = { autoInject: "pages", keep: true,
      harnesses: { omp: { autoInject: "recall", keepOmp: true }, codex: { keepCodex: true } } };
    const originalRecall = { enabled: false, harnesses: { omp: { injectionMode: "auto" }, codex: { maxCandidates: 7 } } };
    const originalHooks = { hooks: {
      UserPromptSubmit: [{ hooks: [{ type: "command", command: "unrelated-prompt" }] }], SessionStart: [{ hooks: [{ type: "command", command: "unrelated-start" }] }] } };
    writeJson(f.coding, originalCoding);
    writeJson(f.recall, originalRecall);
    writeJson(f.hooks, originalHooks);
    const report = await run(f, "install", "all");
    expect(report.length).toBeGreaterThan(0);
    expect(readFileSync(f.stagedOmp, "utf8")).toBe("omp-v1");
    expect(readFileSync(f.stagedCodex, "utf8")).toBe("codex-v1");
    expect(existsSync(f.shim)).toBe(true);
    const hooks = readJson<Hooks>(f.hooks);
    expect(commands(hooks, "UserPromptSubmit").filter(ours)).toHaveLength(1);
    expect(commands(hooks, "SessionStart").filter(ours)).toHaveLength(1);
    const coding = readJson<Coding>(f.coding);
    expect(coding.harnesses.omp).toMatchObject({ autoInject: "none", keepOmp: true });
    expect(coding.harnesses.codex).toMatchObject({ autoInject: "none", keepCodex: true });
    expect(readJson<Recall>(f.recall)).toEqual(originalRecall);
    expect(typeof await run(f, "status", "all")).toBe("string");
    await run(f, "install", "all");
    const twice = readJson<Hooks>(f.hooks);
    expect(commands(twice, "UserPromptSubmit").filter(ours)).toHaveLength(1);
    expect(commands(twice, "SessionStart").filter(ours)).toHaveLength(1);
    const edited = readJson<Coding>(f.coding);
    edited.userAdded = "keep";
    edited.harnesses.omp.keepOmp = "edited";
    writeJson(f.coding, edited);
    await run(f, "uninstall", "omp");
    const afterOmp = readJson<Coding>(f.coding);
    expect(afterOmp.harnesses.omp).toEqual({ autoInject: "recall", keepOmp: "edited" });
    expect(afterOmp.harnesses.codex.autoInject).toBe("none");
    expect(existsSync(f.shim)).toBe(false);
    expect(commands(readJson<Hooks>(f.hooks), "SessionStart").filter(ours)).toHaveLength(1);
    await run(f, "uninstall", "codex");
    expect(readJson<Coding>(f.coding)).toEqual({
      ...originalCoding, userAdded: "keep",
      harnesses: { omp: { autoInject: "recall", keepOmp: "edited" }, codex: { keepCodex: true } },
    });
    expect(readJson<Hooks>(f.hooks)).toEqual(originalHooks);
  });
  it("creates missing smart-recall defaults and updates only the staged runtime", async () => {
    const f = fixture();
    writeJson(f.coding, { keep: true, harnesses: {} });
    await run(f, "install", "all");
    expect(readJson<Recall>(f.recall)).toMatchObject({ enabled: true, harnesses: { omp: { injectionMode: "confirm" }, codex: { injectionMode: "auto" } } });
    writeJson(f.coding, { ...readJson<Coding>(f.coding), userAdded: true });
    const before = outsideRuntime(snapshot(f.home));
    write(join(f.dist, "omp.js"), "omp-v2");
    write(join(f.dist, "codex-hook.js"), "codex-v2");
    await run(f, "update", "all");
    expect(readFileSync(f.stagedOmp, "utf8")).toBe("omp-v2");
    expect(readFileSync(f.stagedCodex, "utf8")).toBe("codex-v2");
    expect(outsideRuntime(snapshot(f.home))).toEqual(before);
  });
  it("aborts unchanged when the autoInject disable confirmation is declined", async () => {
    const f = fixture();
    writeJson(f.coding, { autoInject: "pages", harnesses: { omp: { autoInject: "recall" }, codex: { autoInject: "reflect" } } });
    writeJson(f.hooks, { hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command: "unrelated" }] }] } });
    const before = snapshot(f.home);
    const asked: string[] = [];
    await run(f, "install", "all", async (hosts) => { asked.push(...hosts); return false; }).catch(() => {});
    expect([...new Set(asked)].sort()).toEqual(["codex", "omp"]);
    expect(snapshot(f.home)).toEqual(before);
  });
  it("throws on usage errors", async () => {
    const f = fixture();
    await expect(run(f, "bogus" as unknown as Action, "omp")).rejects.toThrow();
    await expect(run(f, "install", "bogus" as unknown as Target)).rejects.toThrow();
  });
});
