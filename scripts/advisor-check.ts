// Live check of the AI advisor: chat parsing and one review, through the configured free-tier model.
import { DEFAULT_GEMINI_MODEL, GeminiAdvisor, parseChatRules } from '../src/advisor.js';
import { secret } from '../src/secrets.js';
const a = new GeminiAdvisor(process.env.GEMINI_MODEL ?? DEFAULT_GEMINI_MODEL, await secret('gemini'));
let failed = 0;
for (const m of ['make it more conservative and only trade every 5 minutes', 'Tighten my stop: 8% below and 25% above the current price.', 'How am I doing against just holding?', 'why did you move the range?', 'put 40% of the money to work']) {
  const p = await a.parseChat(m);
  if (p.by === 'rules') failed++;
  console.log(JSON.stringify(m), `-> [${p.by}]`, JSON.stringify(p.intent), p.note ? `(fallback: ${p.note})` : '', '| rules:', JSON.stringify(parseChatRules(m)));
}
process.exit(failed ? 1 : 0);
