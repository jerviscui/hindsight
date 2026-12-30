import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { antigravityCommand, manage } from "./installer";

type Action = "install" | "update" | "status" | "uninstall";
type Target = "omp" | "codex" | "antigravity-cli" | "all";
interface Fixture {
  home: string; dist: string; coding: string; recall: string;
  stagedOmp: string; stagedCodex: string; stagedAntigravity: string;
  shim: string; hooks: string; agHooks: string;
}
interface Coding { harnesses: Record<string, Record<string, unknown>>; [key: string]: unknown }
interface Recall { enabled?: boolean; harnesses?: Record<string, Record<string, unknown>>; [key: string]: unknown }
interface Hooks { hooks?: Record<string, { hooks?: { command?: unknown }[] }[]>; [key: string]: unknown }
interface AntigravityEntry { command?: unknown; timeout?: unknown; [key: string]: unknown }
interface AntigravityHooks { [bundle: string]: { PreInvocation?: AntigravityEntry[]; [key: string]: unknown } }
const roots: string[] = [];
const BUNDLE = "hindsight-smart-recall";
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const write = (p: string, s: string) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, s); };
const readJson = <T>(p: string): T => JSON.parse(readFileSync(p, "utf8")) as T;
const writeJson = (p: string, v: unknown) => write(p, JSON.stringify(v));
function fixture(homeName = "home"): Fixture {
  const root = mkdtempSync(join(tmpdir(), "sr-install-")), home = join(root, homeName), dist = join(root, "dist");
  roots.push(root); mkdirSync(home, { recursive: true });
  write(join(dist, "omp.js"), "omp-v1");
  write(join(dist, "codex-hook.js"), "codex-v1");
  write(join(dist, "antigravity-hook.js"), "antigravity-v1");
  write(join(dist, "antigravity-status.js"), "status-v1");
  const hs = join(home, ".hindsight"), ext = join(home, ".omp", "agent", "extensions");
  return { home, dist, coding: join(hs, "coding-agent.json"), recall: join(hs, "smart-recall.json"),
    stagedOmp: join(hs, "smart-recall", "dist", "omp.js"),
    stagedCodex: join(hs, "smart-recall", "dist", "codex-hook.js"),
    stagedAntigravity: join(hs, "smart-recall", "dist", "antigravity-hook.js"),
    shim: join(ext, "hindsight-smart-recall.js"), hooks: join(home, ".codex", "hooks.json"),
    agHooks: join(home, ".gemini", "config", "hooks.json") };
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
const agCommands = (doc: AntigravityHooks, bundle = BUNDLE): string[] =>
  (doc[bundle]?.PreInvocation ?? []).map((h) => h.command).filter((c): c is string => typeof c === "string");
const agOurs = (c: string) => c.includes("smart-recall") && c.includes("antigravity-hook.js");
const expectedAntigravityCommand = (script: string) => `node ${script.includes(" ") ? `"${script}"` : script}`;
describe("smart-recall installer", () => {
  it("installs all hosts, preserves settings/hooks, repeats safely, and selectively restores autoInject", async () => {
    const f = fixture();
    const originalCoding = { autoInject: "pages", keep: true,
      harnesses: {
        omp: { autoInject: "recall", keepOmp: true },
        codex: { keepCodex: true },
        "antigravity-cli": { autoInject: "reflect", keepAg: true },
      } };
    const originalRecall = { enabled: false, harnesses: { omp: { injectionMode: "auto" }, codex: { maxCandidates: 7 } } };
    const originalHooks = { hooks: {
      UserPromptSubmit: [{ hooks: [{ type: "command", command: "unrelated-prompt" }] }], SessionStart: [{ hooks: [{ type: "command", command: "unrelated-start" }] }] } };
    const originalAgHooks = {
      "someone-elses-bundle": { PreInvocation: [{ command: "other-hook" }], Stop: [{ command: "other-stop" }] },
    };
    writeJson(f.coding, originalCoding);
    writeJson(f.recall, originalRecall);
    writeJson(f.hooks, originalHooks);
    writeJson(f.agHooks, originalAgHooks);
    const report = await run(f, "install", "all");
    expect(report.length).toBeGreaterThan(0);
    expect(readFileSync(f.stagedOmp, "utf8")).toBe("omp-v1");
    expect(readFileSync(f.stagedCodex, "utf8")).toBe("codex-v1");
    expect(readFileSync(f.stagedAntigravity, "utf8")).toBe("antigravity-v1");
    expect(existsSync(f.shim)).toBe(true);
    const hooks = readJson<Hooks>(f.hooks);
    expect(commands(hooks, "UserPromptSubmit").filter(ours)).toHaveLength(1);
    expect(commands(hooks, "SessionStart").filter(ours)).toHaveLength(1);
    const agDoc = readJson<AntigravityHooks>(f.agHooks);
    expect(agCommands(agDoc).filter(agOurs)).toHaveLength(1);
    expect(agDoc[BUNDLE].PreInvocation).toEqual([
      { command: expectedAntigravityCommand(f.stagedAntigravity), timeout: 30 },
    ]);
    expect(agDoc["someone-elses-bundle"]).toEqual(originalAgHooks["someone-elses-bundle"]);
    const coding = readJson<Coding>(f.coding);
    expect(coding.harnesses.omp).toMatchObject({ autoInject: "none", keepOmp: true });
    expect(coding.harnesses.codex).toMatchObject({ autoInject: "none", keepCodex: true });
    expect(coding.harnesses["antigravity-cli"]).toMatchObject({ autoInject: "none", keepAg: true });
    expect(readJson<Recall>(f.recall)).toEqual(originalRecall);
    expect(await run(f, "status", "all")).toContain("antigravity-cli: installed");
    await run(f, "install", "all");
    const twice = readJson<Hooks>(f.hooks);
    expect(commands(twice, "UserPromptSubmit").filter(ours)).toHaveLength(1);
    expect(commands(twice, "SessionStart").filter(ours)).toHaveLength(1);
    const agTwice = readJson<AntigravityHooks>(f.agHooks);
    expect(agTwice[BUNDLE].PreInvocation).toHaveLength(1);
    expect(agCommands(agTwice).filter(agOurs)).toHaveLength(1);
    expect(agTwice["someone-elses-bundle"]).toEqual(originalAgHooks["someone-elses-bundle"]);
    const edited = readJson<Coding>(f.coding);
    edited.userAdded = "keep";
    edited.harnesses.omp.keepOmp = "edited";
    edited.harnesses["antigravity-cli"].keepAg = "edited";
    writeJson(f.coding, edited);
    await run(f, "uninstall", "omp");
    const afterOmp = readJson<Coding>(f.coding);
    expect(afterOmp.harnesses.omp).toEqual({ autoInject: "recall", keepOmp: "edited" });
    expect(afterOmp.harnesses.codex.autoInject).toBe("none");
    expect(afterOmp.harnesses["antigravity-cli"].autoInject).toBe("none");
    expect(existsSync(f.shim)).toBe(false);
    expect(commands(readJson<Hooks>(f.hooks), "SessionStart").filter(ours)).toHaveLength(1);
    expect(agCommands(readJson<AntigravityHooks>(f.agHooks)).filter(agOurs)).toHaveLength(1);
    await run(f, "uninstall", "codex");
    expect(readJson<Coding>(f.coding).harnesses.codex).toEqual({ keepCodex: true });
    expect(readJson<Coding>(f.coding).harnesses["antigravity-cli"].autoInject).toBe("none");
    expect(readJson<Hooks>(f.hooks)).toEqual(originalHooks);
    await run(f, "uninstall", "antigravity-cli");
    expect(readJson<Coding>(f.coding)).toEqual({
      ...originalCoding, userAdded: "keep",
      harnesses: {
        omp: { autoInject: "recall", keepOmp: "edited" },
        codex: { keepCodex: true },
        "antigravity-cli": { autoInject: "reflect", keepAg: "edited" },
      },
    });
    expect(readJson<AntigravityHooks>(f.agHooks)).toEqual(originalAgHooks);
    expect(existsSync(f.stagedAntigravity)).toBe(false);
    expect(existsSync(f.stagedOmp)).toBe(false);
    expect(existsSync(f.stagedCodex)).toBe(false);
  });
  it("creates missing smart-recall defaults and updates only the staged runtime", async () => {
    const f = fixture();
    writeJson(f.coding, { keep: true, harnesses: {} });
    await run(f, "install", "all");
    expect(readJson<Recall>(f.recall)).toMatchObject({ enabled: true, harnesses: {
      omp: { injectionMode: "confirm" }, codex: { injectionMode: "auto" }, "antigravity-cli": { injectionMode: "auto" } } });
    writeJson(f.coding, { ...readJson<Coding>(f.coding), userAdded: true });
    const before = outsideRuntime(snapshot(f.home));
    write(join(f.dist, "omp.js"), "omp-v2");
    write(join(f.dist, "codex-hook.js"), "codex-v2");
    write(join(f.dist, "antigravity-hook.js"), "antigravity-v2");
    await run(f, "update", "all");
    expect(readFileSync(f.stagedOmp, "utf8")).toBe("omp-v2");
    expect(readFileSync(f.stagedCodex, "utf8")).toBe("codex-v2");
    expect(readFileSync(f.stagedAntigravity, "utf8")).toBe("antigravity-v2");
    expect(outsideRuntime(snapshot(f.home))).toEqual(before);
  });
  it("aborts unchanged when the autoInject disable confirmation is declined", async () => {
    const f = fixture();
    writeJson(f.coding, { autoInject: "pages", harnesses: {
      omp: { autoInject: "recall" }, codex: { autoInject: "reflect" }, "antigravity-cli": { autoInject: "auto" } } });
    writeJson(f.hooks, { hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command: "unrelated" }] }] } });
    writeJson(f.agHooks, { "someone-else": { PreInvocation: [{ command: "unrelated" }] } });
    const before = snapshot(f.home);
    const asked: string[] = [];
    await run(f, "install", "all", async (hosts) => { asked.push(...hosts); return false; }).catch(() => {});
    expect([...new Set(asked)].sort()).toEqual(["antigravity-cli", "codex", "omp"]);
    expect(snapshot(f.home)).toEqual(before);
  });
  it("throws on usage errors", async () => {
    const f = fixture();
    await expect(run(f, "bogus" as unknown as Action, "omp")).rejects.toThrow();
    await expect(run(f, "install", "bogus" as unknown as Target)).rejects.toThrow();
  });
  it("installs antigravity-cli alone into a dedicated PreInvocation bundle and preserves other customizations", async () => {
    const f = fixture();
    writeJson(f.coding, { harnesses: { "antigravity-cli": { autoInject: "none", keep: true } } });
    const other = { PreInvocation: [{ command: "other-tool" }], Stop: [{ command: "other-stop" }] };
    const own = { PreInvocation: [
      { command: "node /old/smart-recall/dist/antigravity-hook.js" },
      { command: "user-hook" },
    ], Stop: [{ command: "keep-stop" }] };
    writeJson(f.agHooks, { "someone-else": other, [BUNDLE]: own });
    let asked = 0;
    await run(f, "install", "antigravity-cli", async () => { asked++; return true; });
    expect(asked).toBe(0);
    const doc = readJson<AntigravityHooks>(f.agHooks);
    expect(doc["someone-else"]).toEqual(other);
    expect(doc[BUNDLE].Stop).toEqual([{ command: "keep-stop" }]);
    expect(doc[BUNDLE].PreInvocation).toEqual([
      { command: "user-hook" },
      { command: expectedAntigravityCommand(f.stagedAntigravity), timeout: 30 },
    ]);
    expect(existsSync(f.shim)).toBe(false);
    expect(existsSync(f.hooks)).toBe(false);
    await run(f, "uninstall", "antigravity-cli");
    expect(readJson<AntigravityHooks>(f.agHooks)).toEqual({
      "someone-else": other,
      [BUNDLE]: { PreInvocation: [{ command: "user-hook" }], Stop: [{ command: "keep-stop" }] },
    });
  });
  it("quotes the antigravity hook path only when it contains a space", async () => {
    expect(antigravityCommand("C:\\Users\\me\\dist\\antigravity-hook.js")).toBe("node C:\\Users\\me\\dist\\antigravity-hook.js");
    expect(antigravityCommand("/Users/my name/dist/antigravity-hook.js")).toBe('node "/Users/my name/dist/antigravity-hook.js"');
    const f = fixture("home with spaces");
    writeJson(f.coding, { harnesses: { "antigravity-cli": { autoInject: "none" } } });
    await run(f, "install", "antigravity-cli");
    const doc = readJson<AntigravityHooks>(f.agHooks);
    expect(doc[BUNDLE].PreInvocation).toEqual([{ command: `node "${f.stagedAntigravity}"`, timeout: 30 }]);
    expect(await run(f, "status", "antigravity-cli")).toBe("antigravity-cli: installed");
  });
  it("restores inherited autoInject when installing created the antigravity harness layer", async () => {
    const f = fixture();
    writeJson(f.coding, { autoInject: "pages" });
    const asked: string[] = [];
    await run(f, "install", "antigravity-cli", async (hosts) => { asked.push(...hosts); return true; });
    expect(asked).toEqual(["antigravity-cli"]);
    expect(readJson<Coding>(f.coding)).toEqual({
      autoInject: "pages", harnesses: { "antigravity-cli": { autoInject: "none" } },
    });
    await run(f, "uninstall", "antigravity-cli");
    expect(readJson<Coding>(f.coding)).toEqual({ autoInject: "pages" });
  });
  it("reports incomplete wiring and rejects malformed antigravity bundles without writing", async () => {
    const f = fixture();
    writeJson(f.coding, { harnesses: { "antigravity-cli": { autoInject: "none" } } });
    expect(await run(f, "status", "antigravity-cli")).toBe("antigravity-cli: not installed");
    await run(f, "install", "antigravity-cli");
    expect(await run(f, "status", "antigravity-cli")).toBe("antigravity-cli: installed");
    const portable = `node -e "import(require('node:url').pathToFileURL(require('node:path').join(require('node:os').homedir(), '.hindsight/smart-recall/dist/antigravity-hook.js')).href)"`;
    writeJson(f.agHooks, { [BUNDLE]: { PreInvocation: [{ command: portable }] } });
    expect(await run(f, "status", "antigravity-cli")).toBe("antigravity-cli: installed");
    writeJson(f.agHooks, { "someone-else": { PreInvocation: [{ command: "other" }] } });
    expect(await run(f, "status", "antigravity-cli")).toBe("antigravity-cli: incomplete");
    await run(f, "uninstall", "antigravity-cli");
    writeJson(f.coding, { harnesses: { "antigravity-cli": { autoInject: "none" } } });
    writeJson(f.agHooks, { [BUNDLE]: "not-a-bundle" });
    const before = snapshot(f.home);
    await expect(run(f, "install", "antigravity-cli")).rejects.toThrow(/Antigravity hooks/);
    expect(snapshot(f.home)).toEqual(before);
    writeJson(f.agHooks, { [BUNDLE]: { PreInvocation: "not-an-array" } });
    const beforeArray = snapshot(f.home);
    await expect(run(f, "install", "antigravity-cli")).rejects.toThrow(/PreInvocation/);
    expect(snapshot(f.home)).toEqual(beforeArray);
  });
});
