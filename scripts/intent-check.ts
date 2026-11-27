// Live check of the chat parser through the configured free-tier model; exit 1 if any phrase fell back to rules.
import { DEFAULT_GEMINI_MODEL, GeminiParser, parseChatRules } from '../src/intent.js';
import { secret } from '../src/secrets.js';
const a = new GeminiParser(process.env.GEMINI_MODEL ?? DEFAULT_GEMINI_MODEL, await secret('gemini'));
let failed = 0;
for (const m of ['make it more conservative and only trade every 5 minutes', 'Tighten my stop: 8% below and 25% above the current price.', 'How am I doing against just holding?', 'why did you move the range?', 'put 40% of the money to work', 'Set my loss limit to 1% against holding.']) {
  const p = await a.parseChat(m);
  if (p.by === 'rules') failed++;
  console.log(JSON.stringify(m), `-> [${p.by}]`, JSON.stringify(p.intent), p.note ? `(fallback: ${p.note})` : '', '| rules:', JSON.stringify(parseChatRules(m)));
}
process.exit(failed ? 1 : 0);
