// Secrets arrive on stdin, one per line, in the order STDIN_SECRETS names them
// (e.g. STDIN_SECRETS=seed,gemini with `company secret feed <seed-key> <gemini-key> -- ...`).
// Values stay in memory: never printed, logged or written.
import readline from 'node:readline';

let loaded: Promise<Map<string, string>> | undefined;

function load(): Promise<Map<string, string>> {
  const names = (process.env.STDIN_SECRETS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  if (names.length === 0) return Promise.resolve(new Map());
  return new Promise((resolve, reject) => {
    const got = new Map<string, string>();
    const rl = readline.createInterface({ input: process.stdin });
    rl.on('line', (l) => { got.set(names[got.size], l.trim()); if (got.size === names.length) { rl.close(); } });
    rl.once('close', () => (got.size === names.length ? resolve(got) : reject(new Error(`stdin gave ${got.size} of ${names.length} secrets (${names.join(',')})`)) /* names only, never values */));
  });
}

export async function secret(name: string): Promise<string | undefined> {
  if (!(process.env.STDIN_SECRETS ?? '').split(',').map((s) => s.trim()).includes(name)) return undefined;
  loaded ??= load();
  return (await loaded).get(name);
}
