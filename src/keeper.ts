// The keeper: anyone may run it. It asks the vault whether stopOut() would succeed (an eth_call) and sends
// it only then. It needs no permission and no trust, which is the point: the stop does not depend on the agent.
import type { Address } from 'viem';
import { vaultArtifact } from './abi.js';
import { classify } from './errors.js';
import type { Tx, TxRecord } from './setup.js';
import type { Clients } from './wallet.js';

export async function keeperCheck(c: Clients, tx: Tx, vault: Address): Promise<{ fired: boolean; why: string; rec?: TxRecord }> {
  const abi = vaultArtifact().abi;
  try {
    await c.pub.simulateContract({ address: vault, abi, functionName: 'stopOut', account: await c.account('keeper') });
  } catch (e) {
    const f = classify(e);
    if (f.kind !== 'refusal') throw e; // the node failed; that says nothing about the band
    const name = f.name;
    return { fired: false, why: name === 'InsideStopBand' ? 'TWAP inside the stop band' : name === 'NothingToSell' ? 'stopped; nothing left to sell within the bound' : name };
  }
  const rec = await tx.send('keeper', 'keeper: stopOut (anyone may call)', { address: vault, abi, functionName: 'stopOut' });
  return { fired: true, why: 'TWAP left the stop band', rec };
}

/// The keeper as a standing process: check, fire when the vault allows it, sleep, repeat. A send still without
/// a receipt is reconciled before the next check, so one stop is never sent twice. A node failure is logged as a
/// code and the loop carries on: missing one round is the failure mode, not a stuck keeper.
export async function runKeeper(c: Clients, tx: Tx, vault: Address, o: { intervalMs: number; rounds?: number; log?: (line: string) => void }) {
  const log = o.log ?? ((l: string) => console.log(`${new Date().toISOString()} ${l}`));
  let fired = 0;
  for (let i = 0; o.rounds === undefined || i < o.rounds; i++) {
    if (i > 0) await new Promise((r) => setTimeout(r, o.intervalMs));
    try {
      const open = await tx.reconcile();
      if (open.length) { log(`waiting on ${open.length} sent stop(s) without a receipt`); continue; }
      const k = await keeperCheck(c, tx, vault);
      if (k.fired) fired++;
      log(k.fired ? `fired stopOut ${k.rec!.hash}` : `no action (${k.why})`);
    } catch (e) { log(`check failed: ${classify(e).code}`); }
  }
  return { fired };
}
