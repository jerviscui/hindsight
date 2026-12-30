import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export type Host = 'omp' | 'codex' | 'antigravity-cli';
const modes = ['confirm', 'auto', 'manual'] as const;
export type Mode = (typeof modes)[number];
export interface Settings {
  injectionMode: Mode;
  cooldownTurns: number;
  maxCandidates: number;
}

// Absence of an explicit opt-in must not create a second source of automatic recall.
export function settings(host: Host): Settings | undefined {
  let raw;
  try {
    raw = JSON.parse(readFileSync(join(homedir(), '.hindsight', 'smart-recall.json'), 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  const cfg = { ...raw, ...raw.harnesses?.[host] };
  if (cfg.enabled !== true) return;
  const { injectionMode = host === 'omp' ? 'confirm' : 'auto', cooldownTurns = 3,
    maxCandidates = 5 } = cfg;
  if (!modes.includes(injectionMode) ||
      ![cooldownTurns, maxCandidates].every(Number.isSafeInteger) ||
      cooldownTurns < 0 || maxCandidates < 1) {
    throw new Error('Invalid smart-recall.json');
  }
  return { injectionMode, cooldownTurns, maxCandidates };
}
