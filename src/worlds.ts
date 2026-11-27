// Which world (a demo run's directory: world.json, journals, ledger, settings) the desk server serves by default.
// The demo records its directory here when it completes, whatever the directory is called (RUN_DIR or the
// default timestamped name); a run that stopped part-way never becomes the default.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const recordFile = (net: string, runs: string) => join(runs, `${net}-latest.json`);

export function recordCompletedWorld(net: string, dir: string, vault: string, runs = 'runs'): void {
  writeFileSync(recordFile(net, runs), JSON.stringify({ world: dir, vault, completedAt: new Date().toISOString() }, null, 1) + '\n');
}

export function completedWorld(net: string, runs = 'runs'): string {
  const f = recordFile(net, runs);
  if (!existsSync(f)) throw new Error(`no completed ${net} demo run recorded in ${f}: run scripts/demo.ts or set WORLD`);
  return (JSON.parse(readFileSync(f, 'utf8')) as { world: string }).world;
}
