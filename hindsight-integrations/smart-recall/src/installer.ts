import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import defaults from '../smart-recall.example.json';
import type { Host } from './settings';

const hosts: Host[] = ['omp', 'codex', 'antigravity-cli'];
const events = ['UserPromptSubmit', 'SessionStart'];
const artifacts = ['omp.js', 'codex-hook.js', 'antigravity-hook.js', 'antigravity-status.js'];
const antigravityBundle = 'hindsight-smart-recall';
const shim = `// Managed by hindsight-smart-recall
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const entry = join(homedir(), '.hindsight', 'smart-recall', 'dist', 'omp.js');
export default (await import(pathToFileURL(entry).href)).default;
`;
const portableHook = (entry: string) => `node -e "import(require('node:url').pathToFileURL(require('node:path').join(require('node:os').homedir(), '.hindsight/smart-recall/dist/${entry}')).href)"`;
const command = portableHook('codex-hook.js');
// Antigravity runs hooks without a shell on Windows, so quotes would reach node as part of the path.
export const antigravityCommand = (script: string) => `node ${script.includes(' ') ? `"${script}"` : script}`;

interface Options {
  home: string;
  dist: string;
  action: 'install' | 'uninstall' | 'update' | 'status';
  target: Host | 'all';
  confirm: (hosts: Host[]) => Promise<boolean>;
  configPath?: string;
}
interface Binding { changed: boolean; previous?: string; created?: boolean }
interface Manifest { configPath: string; hosts: Partial<Record<Host, Binding>> }
interface AgentConfig {
  autoInject?: string;
  harnesses?: Partial<Record<Host, { autoInject?: string }>>;
}
interface Group { hooks: { type?: string; command?: string; timeout?: number }[] }
interface CodexConfig { hooks?: Record<string, Group[]> }

function read(path: string): string | undefined {
  return existsSync(path) ? readFileSync(path, 'utf8') : undefined;
}
function parse<T>(text: string): T {
  const obj = JSON.parse(text.replace(/^\uFEFF/, ''));
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error('Expected a JSON object');
  return obj;
}
const json = (value: unknown) => JSON.stringify(value, null, 2) + '\n';

// Prepare and validate every change before replacing any user file. Undo earlier writes on failure.
function commit(changes: Map<string, string | undefined>) {
  const undo = new Map<string, string | undefined>();
  function replace(path: string, body: string | undefined) {
    if (body === undefined) return rmSync(path, { force: true });
    mkdirSync(dirname(path), { recursive: true });
    const tmp = path + '.' + randomUUID();
    try {
      writeFileSync(tmp, body, { mode: 0o600 });
      renameSync(tmp, path);
    } finally {
      rmSync(tmp, { force: true });
    }
  }
  try {
    for (const [path, body] of changes) {
      const before = read(path);
      if (before === body) continue;
      replace(path, body);
      undo.set(path, before);
    }
  } catch (error) {
    for (const [path, before] of [...undo].reverse()) replace(path, before);
    throw error;
  }
}

function antigravityHooks(path: string, install: boolean, changes: Map<string, string | undefined>, command: string) {
  const original = read(path);
  if (original === undefined && !install) return;
  const config = parse<Record<string, unknown>>(original ?? '{}');
  const existing = config[antigravityBundle];
  if (!install && existing === undefined) return;
  const bundle: Record<string, unknown> = {};
  if (existing !== undefined) {
    if (existing === null || typeof existing !== 'object' || Array.isArray(existing)) {
      throw new Error('Invalid Antigravity hooks bundle: ' + antigravityBundle);
    }
    Object.assign(bundle, existing);
  }
  const previous = bundle.PreInvocation;
  let before: unknown[] = [];
  if (previous !== undefined) {
    if (!Array.isArray(previous)) throw new Error('Invalid Antigravity PreInvocation hooks');
    before = previous;
  }
  const kept = before.filter(entry => {
    if (!entry || typeof entry !== 'object' || !('command' in entry)) return true;
    return !(typeof entry.command === 'string' &&
      entry.command.includes('smart-recall') && entry.command.includes('antigravity-hook.js'));
  });
  if (!install && kept.length === before.length) return;
  if (install) kept.push({ command, timeout: 30 });
  if (kept.length) bundle.PreInvocation = kept;
  else delete bundle.PreInvocation;
  if (Object.keys(bundle).length) config[antigravityBundle] = bundle;
  else delete config[antigravityBundle];
  changes.set(path, json(config));
}

function antigravityWired(path: string, command: string): boolean {
  const bundle = parse<Record<string, unknown>>(read(path) ?? '{}')[antigravityBundle];
  if (!bundle || typeof bundle !== 'object' || Array.isArray(bundle) || !('PreInvocation' in bundle)) return false;
  const hooks = bundle.PreInvocation;
  return Array.isArray(hooks) && hooks.some(entry =>
    !!entry && typeof entry === 'object' && 'command' in entry &&
    (entry.command === command || entry.command === portableHook('antigravity-hook.js')));
}

function codexHooks(path: string, install: boolean, changes: Map<string, string | undefined>) {
  const original = read(path);
  if (!original && !install) return;
  const config = parse<CodexConfig>(original ?? '{}');
  const hooks = config.hooks ??= {};
  for (const event of events) {
    const groups = hooks[event] ?? [];
    const kept: Group[] = groups.flatMap(group => {
      const remaining = group.hooks.filter(h => h.command !== command);
      if (remaining.length === group.hooks.length) return [group];
      return remaining.length ? [{ ...group, hooks: remaining }] : [];
    });
    if (install) kept.push({ hooks: [{ type: 'command', command, timeout: 30 }] });
    if (kept.length) hooks[event] = kept;
    else delete hooks[event];
  }
  changes.set(path, json(config));
}

export async function manage({ home, dist, action, target, confirm, configPath }: Options): Promise<string> {
  const root = join(home, '.hindsight');
  const runtime = join(root, 'smart-recall');
  const manifest = join(runtime, 'installation.json');
  const settings = join(root, 'smart-recall.json');
  const omp = join(home, '.omp', 'agent', 'extensions', 'hindsight-smart-recall.js');
  const codex = join(home, '.codex', 'hooks.json');
  const antigravity = join(home, '.gemini', 'config', 'hooks.json');
  const saved = read(manifest);
  const state: Manifest = saved === undefined
    ? { configPath: configPath ?? join(root, 'coding-agent.json'), hosts: {} }
    : parse(saved);
  if (!['install', 'update', 'uninstall', 'status'].includes(action) || (target !== 'all' && !hosts.includes(target))) {
    throw new Error('Unknown Smart Recall action or host');
  }
  const selected = target === 'all' ? hosts : [target];
  const changes = new Map<string, string | undefined>();
  const staged = (name: string) => join(runtime, 'dist', name);
  const antigravityHook = antigravityCommand(staged('antigravity-hook.js'));
  if (action === 'status') {
    const preferences = parse<{ enabled?: boolean; harnesses?: Partial<Record<Host, { enabled?: boolean }>> }>(read(settings) ?? '{}');
    const agent = parse<AgentConfig>(read(state.configPath) ?? '{}');
    return selected.map(host => {
      if (!state.hosts[host]) return host + ': not installed';
      const wired = host === 'omp' ? read(omp) === shim
        : host === 'codex' ? events.every(event =>
          parse<CodexConfig>(read(codex) ?? '{}').hooks?.[event]?.some(g => g.hooks.some(h => h.command === command)))
        : antigravityWired(antigravity, antigravityHook);
      const ready = wired && artifacts.every(f => existsSync(staged(f))) && existsSync(settings) && existsSync(state.configPath);
      const enabled = preferences.harnesses?.[host]?.enabled ?? preferences.enabled;
      const original = agent.harnesses?.[host]?.autoInject ?? agent.autoInject;
      return host + ': ' + (ready ? 'installed' : 'incomplete') +
        (enabled ? '' : ' (Smart Recall disabled)') +
        (original === 'none' ? '' : ' (Coding Agent autoInject active)');
    }).join('\n');
  }
  if (action === 'install' || action === 'update') {
    if (action === 'update' && !saved) throw new Error('Install Smart Recall first');
    if (!saved && [...artifacts.map(staged), join(runtime, 'package.json')].some(file => existsSync(file))) {
      throw new Error('Refusing to overwrite unmanaged files in ' + runtime);
    }
    for (const name of artifacts) changes.set(staged(name), readFileSync(join(dist, name), 'utf8'));
    changes.set(join(runtime, 'package.json'), json({ type: 'module' }));
    if (action === 'update') {
      commit(changes);
      return 'Smart Recall runtime updated';
    }
    if (configPath && configPath !== state.configPath) throw new Error('Coding Agent config path changed');
    const preferences = read(settings);
    if (preferences === undefined) changes.set(settings, json(defaults));
    else parse(preferences);
  }
  const install = action === 'install';
  const before = read(state.configPath);
  if (install && before === undefined) throw new Error('Configure Coding Agent first: ' + state.configPath);
  const agent = parse<AgentConfig>(before ?? '{}');
  const conflicts: Host[] = [];
  let modified = false;
  const originalHooks = selected.includes('codex') ? read(codex) : undefined;
  const originalAntigravity = selected.includes('antigravity-cli') ? read(antigravity) : undefined;
  for (const host of selected) {
    const binding = state.hosts[host];
    if (!install && !binding) continue;
    if (host === 'omp') {
      const current = read(omp);
      if (current !== undefined && current !== shim) throw new Error('Refusing to replace modified ' + omp);
      changes.set(omp, install ? shim : undefined);
    } else if (host === 'codex') {
      codexHooks(codex, install, changes);
    } else {
      antigravityHooks(antigravity, install, changes, antigravityHook);
    }
    const layer = agent.harnesses?.[host];
    if (install) {
      if ((layer?.autoInject ?? agent.autoInject) !== 'none') {
        conflicts.push(host);
        state.hosts[host] = { changed: true, previous: layer?.autoInject, created: !layer };
        agent.harnesses ??= {};
        agent.harnesses[host] = { ...layer, autoInject: 'none' };
        modified = true;
      } else if (!binding) state.hosts[host] = { changed: false };
    } else {
      if (binding?.changed && layer?.autoInject === 'none') {
        if (binding.previous === undefined) delete layer.autoInject;
        else layer.autoInject = binding.previous;
        if (binding.created && !Object.keys(layer).length) delete agent.harnesses![host];
        if (!Object.keys(agent.harnesses!).length) delete agent.harnesses;
        modified = true;
      }
      delete state.hosts[host];
    }
  }
  if (conflicts.length && !(await confirm(conflicts))) return 'Cancelled; no changes';
  if (changes.has(codex) && originalHooks !== read(codex)) throw new Error('Codex hooks changed; retry');
  if (changes.has(antigravity) && originalAntigravity !== read(antigravity)) throw new Error('Antigravity hooks changed; retry');
  if (modified) {
    if (before !== read(state.configPath)) throw new Error('Configuration changed during installation; retry');
    changes.set(state.configPath, json(agent));
  }
  if (Object.keys(state.hosts).length) changes.set(manifest, json(state));
  else if (saved) {
    for (const name of artifacts) changes.set(staged(name), undefined);
    changes.set(join(runtime, 'package.json'), undefined);
    changes.set(manifest, undefined);
  }
  commit(changes);
  return (install ? 'Installed: ' : 'Uninstalled: ') + selected.join(', ');
}
