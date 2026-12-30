import { injectionNotice } from '../../coding-agents/src/core/injection-display';
import { run, reset } from './engine';

let data = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) data += chunk;
const event = JSON.parse(data);
if (event.session_id && event.hook_event_name === 'SessionStart') {
  if (event.source === 'compact' || event.source === 'clear') reset('codex', event.session_id);
} else if (event.session_id && event.hook_event_name === 'UserPromptSubmit') {
  const result = await run({
    host: 'codex', sessionId: event.session_id, cwd: event.cwd || process.cwd(),
    prompt: event.prompt ?? event.user_prompt ?? '',
  });
  process.stdout.write(JSON.stringify({
    systemMessage: injectionNotice(
      result.displayInjection,
      result.context,
      'Smart Recall',
      result.notice
    ),
    hookSpecificOutput: result.context
      ? { hookEventName: 'UserPromptSubmit', additionalContext: result.context }
      : undefined,
  }));
}
