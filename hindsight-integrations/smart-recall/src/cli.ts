#!/usr/bin/env node
import { homedir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { manage } from './installer';

const usage = 'hindsight-smart-recall install <omp|codex|antigravity-cli|all> [--yes]\n' +
  'hindsight-smart-recall uninstall <omp|codex|antigravity-cli|all>\n' +
  'hindsight-smart-recall status [omp|codex|antigravity-cli|all]\n' +
  'hindsight-smart-recall update';

async function main(args: string[]) {
  const yes = args.includes('--yes');
  const [action, target, extra] = args.filter(arg => arg !== '--yes');
  if (!action || action === '--help' || action === '-h') return usage;
  if ((action !== 'install' && action !== 'uninstall' && action !== 'update' && action !== 'status') ||
      (target !== undefined && target !== 'omp' && target !== 'codex' && target !== 'antigravity-cli' && target !== 'all') ||
      ((action === 'install' || action === 'uninstall') && !target) ||
      (action === 'update' && target) || (yes && action !== 'install') || extra) throw new Error(usage);
  return manage({
    home: homedir(), dist: dirname(fileURLToPath(import.meta.url)), action, target: target ?? 'all',
    configPath: process.env.HINDSIGHT_CONFIG ? resolve(process.env.HINDSIGHT_CONFIG) : undefined,
    async confirm(hosts) {
      if (yes) return true;
      if (!process.stdin.isTTY) throw new Error('Disabling Coding Agent autoInject requires confirmation. Use install with --yes to agree.');
      const ui = createInterface({ input: process.stdin, output: process.stdout });
      try {
        const answer = await ui.question('Disable Coding Agent autoInject for ' + hosts.join(', ') + ' to prevent duplicate recall? [y/N] ');
        return /^(y|yes)$/i.test(answer.trim());
      } finally {
        ui.close();
      }
    },
  });
}

try {
  console.log(await main(process.argv.slice(2)));
} catch (error) {
  console.error(error instanceof SyntaxError ? 'Invalid JSON configuration' : (error as Error).message);
  process.exitCode = 1;
}
