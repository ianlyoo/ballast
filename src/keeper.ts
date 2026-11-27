// The keeper: anyone may run it. It asks the vault whether stopOut() would succeed (an eth_call) and sends
// it only then. It needs no permission and no trust, which is the point: the stop does not depend on the agent.
import type { Address } from 'viem';
import { vaultArtifact } from './abi.js';
import type { Tx, TxRecord } from './setup.js';
import type { Clients } from './wallet.js';

export async function keeperCheck(c: Clients, tx: Tx, vault: Address): Promise<{ fired: boolean; why: string; rec?: TxRecord }> {
  const abi = vaultArtifact().abi;
  try {
    await c.pub.simulateContract({ address: vault, abi, functionName: 'stopOut', account: await c.account('keeper') });
  } catch (e: any) {
    let name = 'reverted';
    for (let x = e; x; x = x.cause) if (x.data?.errorName) { name = x.data.errorName; break; }
    return { fired: false, why: name === 'InsideStopBand' ? 'TWAP inside the stop band' : name === 'NothingToSell' ? 'stopped; nothing more to sell within the bound' : name };
  }
  const rec = await tx.send('keeper', 'keeper: stopOut (anyone may call)', { address: vault, abi, functionName: 'stopOut' });
  return { fired: true, why: 'TWAP left the stop band', rec };
}
