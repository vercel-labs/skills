import '../env.ts';
import { PassThrough } from 'node:stream';
import { runFind } from '../../src/commands/find.ts';

// Run in a clean child process so agent detection and the fake TTY stay isolated.
const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {} });
Object.defineProperty(process, 'stdin', { value: stdin });

const narrow = process.argv[2] !== undefined;
if (narrow) Object.defineProperty(process.stdout, 'columns', { value: Number(process.argv[2]) });

const skills = Array.from({ length: narrow ? 2 : 10 }, (_, i) => {
  const name = narrow ? `demo-${i + 1}-accessible-forms-and-buttons-guide` : `demo${i + 1}`;
  return { id: `acme/skills/${name}`, name, source: 'acme/skills', installs: 100 - i };
});

globalThis.fetch = async () => {
  // Let the prompt render the response before navigating, independent of its debounce.
  setImmediate(() => {
    stdin.write('\x1b[B'.repeat(narrow ? 1 : 8));
    console.log = () => {}; // Omit the cancellation message from the captured frame.
    stdin.emit('keypress', '', { name: 'escape' });
  });
  return Response.json({ skills });
};

stdin.write('demo');
await runFind([]);
