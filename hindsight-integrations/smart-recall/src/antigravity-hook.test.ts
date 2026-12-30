import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { claimPromptMark } from '../../coding-agents/src/core/session-cache';
import { reset } from './engine';
import { recallStatus, updateStatus } from './antigravity-status';
import { invokeHook } from './hook-test-util';

const { recall, settings } = vi.hoisted(() => ({ recall: vi.fn(), settings: vi.fn() }));
vi.mock('./settings', () => ({ settings }));
vi.mock('./recall', () => ({ connect: () => ({
  scopeKey: 'scope', writeTools: false, injectQueryStrip: [], recall, displayInjection: 'full',
}) }));

const host = 'antigravity-cli';
const conversationId = randomUUID();
const root = mkdtempSync(join(tmpdir(), 'smart-recall-agy-'));
const transcriptPath = join(root, 'transcript.jsonl');
const append = (type: string, content: string) =>
  appendFileSync(transcriptPath, JSON.stringify({ type, content }) + '\n');
const invoke = (workspacePaths = [root]) => invokeHook(() => import('./antigravity-hook'), {
  conversationId, transcriptPath, workspacePaths,
});

afterEach(() => {
  updateStatus(conversationId);
  reset(host, conversationId);
  for (const key of [host, 'smart-recall-antigravity-cli']) {
    rmSync(join(tmpdir(), `hindsight-${key}`, `${conversationId}.recalled`), { force: true });
  }
  rmSync(root, { recursive: true, force: true });
});

it('recalls once per user turn independently of Coding Agent and handles mid-task follow-ups', async () => {
  settings.mockReturnValue({ injectionMode: 'auto', cooldownTurns: 3, maxCandidates: 5 });
  recall.mockResolvedValue([{ id: '1', text: 'retry policy' }]);
  const silent = { injectSteps: [] };
  const injected = { injectSteps: [{ systemMessage: { systemMessage: expect.stringContaining('retry policy') } }] };
  append('USER_INPUT', 'How should we retry?');
  claimPromptMark(host, conversationId, 0);
  expect(await invoke([])).toEqual(silent);
  expect(await invoke()).toEqual(injected);
  expect(settings).toHaveBeenCalledWith(host);
  append('GENERIC', 'tool output');
  expect(await invoke()).toEqual(silent);
  expect(recallStatus({ conversation_id: conversationId })).toEqual({
    badge: 'Hindsight +1', lines: ['  1. retry policy'],
  });
  append('USER_INPUT', 'A normal follow-up');
  expect(await invoke()).toEqual(silent);
  expect(recallStatus({ conversation_id: conversationId })).toBeUndefined();
  settings.mockReturnValue({ injectionMode: 'manual', cooldownTurns: 3, maxCandidates: 5 });
  append('USER_INPUT', 'recall: retry details');
  append('PLANNER_RESPONSE', 'working');
  expect(await invoke()).toEqual(injected);
  expect(await invoke()).toEqual(silent);
  expect(recall.mock.calls).toEqual([['How should we retry?'], ['retry details']]);
  append('USER_INPUT', 'recall: missing');
  recall.mockResolvedValue([]);
  expect(await invoke()).toEqual(silent);
});

it('isolates sessions, clips terminal text and hides details outside full mode', () => {
  const data = { session_id: conversationId, terminal_width: 12 };
  updateStatus(conversationId, 'full', ['\x1b[31m记忆\n内容']);
  expect(recallStatus({ conversation_id: randomUUID() })).toBeUndefined();
  expect(recallStatus(data)?.lines).toEqual(['  1. 记忆 …']);
  updateStatus(conversationId, 'summary', ['private', 'second']);
  expect(recallStatus(data)).toEqual({ badge: 'Hindsight +2', lines: [] });
  updateStatus(conversationId, 'off', ['private']);
  expect(recallStatus(data)).toBeUndefined();
});
