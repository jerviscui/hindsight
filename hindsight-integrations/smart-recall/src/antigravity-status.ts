import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';

const dir = join(tmpdir(), 'hindsight-smart-recall-antigravity-cli');
const file = (id: string) => join(dir, `${id}.display.json`);
const lifetime = 5 * 60_000;

// Treat memory as untrusted terminal text. Budget two cells for non-ASCII characters.
function clip(text: string, width: number) {
  let out = '';
  for (const ch of text) {
    width -= ch.charCodeAt(0) < 128 ? 1 : 2;
    if (width < 1) return out + '…';
    out += ch;
  }
  return out;
}

export function updateStatus(id: string, mode?: 'off' | 'summary' | 'full', texts?: string[]) {
  if (!/^[\w-]+$/.test(id)) return;
  const path = file(id);
  try {
    if (!texts?.length || (mode !== 'summary' && mode !== 'full')) {
      rmSync(path, { force: true });
      return;
    }
    const lines = mode === 'full' ? texts.slice(0, 5).map(text => clip(stripVTControlCharacters(text)
      .replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim(), 240)) : undefined;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = path + '.' + randomUUID();
    try {
      writeFileSync(tmp, JSON.stringify({ count: texts.length, lines, expires: Date.now() + lifetime }), { mode: 0o600 });
      renameSync(tmp, path);
    } finally {
      rmSync(tmp, { force: true });
    }
  } catch {
    // Display failures must not suppress the actual injection.
  }
}

export function recallStatus(data: { conversation_id?: string; session_id?: string; terminal_width?: number }) {
  const id = data.conversation_id || data.session_id;
  if (!id || !/^[\w-]+$/.test(id)) return;
  try {
    const path = file(id);
    const status = JSON.parse(readFileSync(path, 'utf8'));
    if (Date.now() >= status.expires) {
      rmSync(path, { force: true });
      return;
    }
    const width = Math.max(1, (Number(data.terminal_width) || 100) - 1);
    const lines: string[] = status.lines ?? [];
    return {
      badge: `Hindsight +${status.count}`,
      lines: lines.map((text, index) => clip(`  ${index + 1}. ${text}`, width)),
    };
  } catch {
    return undefined;
  }
}
