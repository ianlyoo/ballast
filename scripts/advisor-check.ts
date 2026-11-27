import { GeminiAdvisor, parseChatRules } from '../src/advisor.js';
import { secret } from '../src/secrets.js';
const a = new GeminiAdvisor(process.env.GEMINI_MODEL ?? 'gemini-2.5-flash', await secret('gemini'));
for (const m of ['make it more conservative and only trade every 5 minutes', 'set my stop loss band to 12% below and 20% above', 'how am I doing vs just holding?', 'use 40% of the funds']) {
  console.log(JSON.stringify(m), '->', JSON.stringify(await a.parseChat(m)), '| rules:', JSON.stringify(parseChatRules(m)));
}
