import { claimPromptMark } from '../../coding-agents/src/core/session-cache';
import { readAntigravityPromptTurn } from '../../coding-agents/src/core/transcript-antigravity';
import { run } from './engine';
import { updateStatus } from './antigravity-status';

async function preInvocation(data: string) {
  const event = JSON.parse(data);
  const sessionId = event?.conversationId;
  const cwd = Array.isArray(event?.workspacePaths) && event.workspacePaths[0];
  if (typeof sessionId !== 'string' || !/^[\w-]+$/.test(sessionId) ||
      typeof cwd !== 'string' || !cwd || typeof event.transcriptPath !== 'string') return;

  // PreInvocation also fires after tool calls. Coding Agent claims the same turn independently.
  const turn = readAntigravityPromptTurn(event.transcriptPath);
  if (!turn || !claimPromptMark('smart-recall-antigravity-cli', sessionId, turn.line)) return;
  const result = await run({ host: 'antigravity-cli', sessionId, cwd, prompt: turn.prompt });
  updateStatus(sessionId, result.displayInjection, result.displayTexts);
  return result.context;
}

let data = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) data += chunk;
const context = await preInvocation(data).catch(() => undefined);
// Antigravity's systemMessage is model-visible, not a channel for UI notices.
process.stdout.write(JSON.stringify({
  injectSteps: context ? [{ systemMessage: { systemMessage: context } }] : [],
}));
