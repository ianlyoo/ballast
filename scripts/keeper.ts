// An independent keeper for one vault: anyone can run it, with any funded key, on any machine. It is the
// continuous coverage the band stop needs; the desk server does not run it.
//   company secret feed token-hsk-testnet-deployer -- \
//     env BALLAST_NETWORK=testnet STDIN_SECRETS=seed WORLD=runs/testnet-3 KEEPER_INTERVAL_SEC=30 npx tsx scripts/keeper.ts
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { networkFromEnv } from '../src/config.js';
import { TxJournal } from '../src/journal.js';
import { runKeeper } from '../src/keeper.js';
import { Tx, type World } from '../src/setup.js';
import { clients } from '../src/wallet.js';

const worldDir = process.env.WORLD ?? 'runs/testnet-3';
const w: World = JSON.parse(readFileSync(join(worldDir, 'world.json'), 'utf8'));
const c = clients(networkFromEnv());
const tx = new Tx(c, true, new TxJournal(join(worldDir, 'keeper-journal.jsonl')));
const intervalSec = Number(process.env.KEEPER_INTERVAL_SEC ?? 30);
console.log(`keeper for vault ${w.vault} on ${c.net.name}, every ${intervalSec}s, as ${(await c.account('keeper')).address}`);
await runKeeper(c, tx, w.vault, { intervalMs: intervalSec * 1000, rounds: process.env.ONCE === '1' ? 1 : undefined });
