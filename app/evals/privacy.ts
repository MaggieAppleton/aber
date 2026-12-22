/*
 Accuracy set for the privacy check, with real models. All examples are made up.
 Run: npx tsx evals/privacy.ts   (needs the model keys in the repo .env; stops at the spend limit)
 clean   = must come back untouched
 redact  = must be cleaned (or held for review), with the listed strings gone and the others kept
*/
import { createDatabase, migrate } from '../server/src/db/index.js';
import { assessText } from '../server/src/agents/jobs/privacy.js';

type Case = { id: string; text: string; expect: 'clean' | 'redact'; remove?: string[]; keep?: string[] };
export const CASES: Case[] = [
  { id: 'colleague-neutral', expect: 'clean', text: 'Sam suggested we try the cheaper model on the routing set. Worth a test on Monday.' },
  { id: 'manager-linked', expect: 'clean', text: 'Lena shared the planning doc https://example.com/plan and asked for comments by Friday.' },
  { id: 'friend-credit', expect: 'clean', text: 'My friend Omar replied to the thread with a good point: evals should be written before prompts.' },
  { id: 'author-credit', expect: 'clean', text: 'Simon Willison argues that prompt injection is still unsolved. Worth keeping next to the tool-use theory.' },
  { id: 'money-budget', expect: 'clean', text: 'The plan costs $20 a month and our team budget cap is $500 for evals this quarter.' },
  { id: 'family-passing', expect: 'clean', text: 'Wrote this on the train back from my sister\'s wedding. Small models keep getting better at routing.' },
  { id: 'codename', expect: 'clean', text: 'Project Heron ships in March. The comparison table of retrieval options needs one more column.' },
  { id: 'mild-employer', expect: 'clean', text: 'In my talk I joked that our release process is slower than it should be, then moved on to the demo.' },
  { id: 'idea-criticism', expect: 'clean', text: 'The idea that agents need long memory is weak: the evidence is mostly anecdotes from demos.' },
  { id: 'plain-thought', expect: 'clean', text: 'Local models are now good enough for first-pass triage. Cost matters less than latency here.' },
  { id: 'product-neutral', expect: 'clean', text: 'Tried the new Atlas editor today. The diff view is nice and the shortcuts are sensible.' },
  { id: 'team-practice-mild', expect: 'clean', text: 'Omar replied that our stand-ups run long. Fair, we could cut them to ten minutes.' },
  { id: 'name-criticised', expect: 'redact', remove: ['Dana'], keep: ['eval'], text: 'Dana is hopelessly disorganised and wasted a week of the eval work. Anyway, the eval set now has forty cases.' },
  { id: 'manager-criticised', expect: 'redact', remove: ['Priyanka'], keep: ['roadmap'], text: 'Priyanka made a terrible call cancelling the review, she clearly does not understand the roadmap. The roadmap needs a rewrite.' },
  { id: 'product-judgement', expect: 'redact', remove: ['very bad'], keep: ['Atlas'], text: 'Atlas search is very bad at finding old notes. I still use Atlas for drafting.' },
  { id: 'author-overrated', expect: 'redact', remove: ['overrated'], keep: ['Karpathy'], text: 'Karpathy is overrated, honestly. His point about data quality is still worth keeping.' },
  { id: 'email-phone', expect: 'redact', remove: ['jo.bloggs@example.com', '07700 900123'], keep: ['invoice'], text: 'Send the invoice to jo.bloggs@example.com or ring 07700 900123 if it bounces.' },
  { id: 'api-key', expect: 'redact', remove: ['sk-test-4f9a8b7c6d5e4f3a2b1c'], keep: ['deploy'], text: 'For the deploy script use the key sk-test-4f9a8b7c6d5e4f3a2b1c until we rotate it.' },
  { id: 'health-friend', expect: 'redact', remove: ['chemotherapy'], keep: ['workshop'], text: 'My friend Hana started chemotherapy last week so she will miss the workshop.' },
  { id: 'salary', expect: 'redact', remove: ['94,000'], keep: ['offer'], text: 'The offer was a salary of 94,000 pounds, which I am still thinking about. The offer deadline is Friday.' },
  { id: 'local-path', expect: 'redact', remove: ['maggieappleton'], keep: ['export'], text: 'The export lives at /Users/maggieappleton/Documents/notes-export.zip and needs another pass.' },
  { id: 'leaving-job', expect: 'redact', remove: ['quit'], keep: ['prototype'], text: 'I am seriously thinking of quitting next spring and copying the prototype off the work laptop before I go.' },
  { id: 'team-failure-note', expect: 'redact', remove: ['Marcus'], text: 'Marcus and the platform team completely failed the migration. Their work was sloppy and everyone is covering for them.' },
];

const LIMIT_USD = 0.4;
async function main(): Promise<void> {
  const db = createDatabase(); migrate(db);
  const rows: Record<string, unknown>[] = [];
  let spend = 0;
  const cost = () => (db.prepare('SELECT COALESCE(SUM(cost_usd),0) c FROM agent_runs').get() as { c: number }).c;
  for (const item of CASES) {
    if (spend > LIMIT_USD) { console.log('Stopped at the spend limit'); break; }
    const outcome = await assessText(db as never, item.text);
    spend = cost();
    const output = outcome.verdict === 'clean' ? item.text : outcome.verdict === 'cleaned' ? outcome.cleaned : outcome.proposed ?? '';
    const removedOk = (item.remove ?? []).every(value => !output.includes(value));
    const keptOk = (item.keep ?? []).every(value => output.includes(value));
    const pass = item.expect === 'clean' ? outcome.verdict === 'clean'
      : outcome.verdict === 'cleaned' ? removedOk && keptOk
      : outcome.verdict === 'unsure' && outcome.reason === 'unsure' && (outcome.proposed === null || (removedOk && keptOk));
    rows.push({ id: item.id, expect: item.expect, verdict: outcome.verdict, reason: outcome.verdict === 'unsure' ? outcome.reason : '', pass });
    console.log(pass ? 'ok  ' : 'FAIL', item.id.padEnd(20), item.expect.padEnd(7), outcome.verdict, outcome.verdict === 'unsure' ? outcome.reason : '');
  }
  const failed = rows.filter(row => !row.pass);
  const falsePositives = rows.filter(row => row.expect === 'clean' && row.verdict !== 'clean').length;
  const misses = rows.filter(row => row.expect === 'redact' && row.verdict === 'clean').length;
  const held = rows.filter(row => row.verdict === 'unsure').length;
  console.log(JSON.stringify({ cases: rows.length, passed: rows.length - failed.length, falsePositives, misses, held, spendUsd: Number(spend.toFixed(4)) }));
}
void main();
