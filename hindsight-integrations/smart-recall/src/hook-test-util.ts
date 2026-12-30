import { Readable } from 'node:stream';
import { vi } from 'vitest';

export async function invokeHook(load: () => Promise<unknown>, event: object) {
  const stdin = Object.getOwnPropertyDescriptor(process, 'stdin');
  Object.defineProperty(process, 'stdin', {
    configurable: true,
    value: Readable.from([JSON.stringify(event)]),
  });
  const writes: string[] = [];
  const write = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    writes.push(String(chunk));
    return true;
  });
  try {
    vi.resetModules();
    await load();
  } finally {
    write.mockRestore();
    if (stdin) Object.defineProperty(process, 'stdin', stdin);
    else Reflect.deleteProperty(process, 'stdin');
  }
  return JSON.parse(writes.join(''));
}
