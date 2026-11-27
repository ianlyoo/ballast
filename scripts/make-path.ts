// Builds demo/path.json: the fair-price path a demo run replays, one agent tick per step.
//  - real: the last 12 HSK/USDT 4-hour closes from Gate's public API (timestamps kept), so the desk faces
//    a real market, compressed in time;
//  - history: 120 real 1-minute closes (Gate) for the volatility estimate;
//  - scripted, and labelled as such: one step where the pool does not follow the exchanges (a gap the
//    desk's inventory trade closes), one chat step, and a synthetic crash: two steps with the agent online
//    (its own loss limit), then the agent offline (the vault's band stop, which anyone may trigger).
import { writeFileSync } from 'node:fs';
const CHAT = ['Tighten my stop: 8% below and 25% above the current price.', 'Set my loss limit to 1% against holding.'];
const ONLINE = 2; // crash steps the agent sees before it goes offline
const get = async (u: string) => (await fetch(u)).json() as Promise<string[][]>;
const U4 = 'https://api.gateio.ws/api/v4/spot/candlesticks?currency_pair=HSK_USDT&interval=4h&limit=12';
const U1 = 'https://api.gateio.ws/api/v4/spot/candlesticks?currency_pair=HSK_USDT&interval=1m&limit=120';
const c4 = await get(U4), c1 = await get(U1);
const real = c4.map((r) => ({ price: Number(r[2]), label: `real: Gate HSK/USDT 4h close ${new Date(Number(r[0]) * 1000).toISOString().slice(0, 16)}Z`, source: 'gate-4h' }));
// the step after the largest one-candle rise is replayed with the pool left behind (takers held back)
let jump = 1;
for (let i = 1; i < real.length; i++) if (real[i].price / real[i - 1].price > real[jump].price / real[jump - 1].price) jump = i;
const steps: any[] = real.map((s, i) => ({ ...s, ...(i === jump ? { lag: true, label: s.label + ' · scripted: pool lags the exchanges' } : {}) }));
const last = real[real.length - 1].price;
steps.push({ price: last, chat: CHAT, label: 'scripted: owner tightens the stop band and the loss limit in chat' });
const crash = [0.98, 0.94, 0.89, 0.82, 0.78];
crash.forEach((f, k) => steps.push({ price: Number((last * f).toFixed(6)), ...(k >= ONLINE ? { agentOffline: true } : {}),
  label: `synthetic stress ${k + 1}/${crash.length}: ${Math.round((f - 1) * 100)}% while the agent is ${k >= ONLINE ? 'offline' : 'online'}` }));
writeFileSync('demo/path.json', JSON.stringify({ generated: new Date().toISOString(), sources: [U4, U1], history: c1.map((r) => Number(r[2])), steps }, null, 1));
console.log(steps.map((s) => `${s.price}  ${s.label}`).join('\n'));
