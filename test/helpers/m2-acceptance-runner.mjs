import { parseArgs } from 'node:util';

// G0–G6 isolate HOME before loading the plugin. G7 needs a separate, explicitly
// authorized local process so the official CLI can use its own login context.
const { values } = parseArgs({ options: {
  gate: { type: 'string' }, fork: { type: 'string' },
  'allow-real': { type: 'boolean' }, model: { type: 'string' },
} });
if (values.gate === 'codex-e2e') {
  if (values.fork !== undefined || !values['allow-real'] || !values.model) {
    throw Error('G7 requires --allow-real and --model, without --fork');
  }
  const { runReal } = await import('./m2-codex-e2e.mjs');
  const report = await runReal({ model: values.model });
  if (report.status !== 'passed') process.exitCode = 1;
} else {
  await import('./m2-local-gates.mjs');
}
