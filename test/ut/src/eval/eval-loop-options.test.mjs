import test from 'node:test';
import assert from 'node:assert/strict';
import { runEvalLoopCycle } from '../../../../dist/eval/loop.js';

const store = {};

test('out-of-range and non-numeric loop options are rejected before touching the store', async () => {
  for (const options of [
    { max: 0 },
    { max: 11 },
    { max: 2.5 },
    { max: '3' },
    { max: null },
    { max: true },
    { minEpisodes: 0 },
    { maxPerDay: 0 },
    { maxPerDay: '2' },
    { trafficBps: 0 },
    { trafficBps: 5_001 },
    { trafficBps: NaN },
    { cooldownMs: -1 },
    { maxRepositories: 0 },
  ]) {
    await assert.rejects(() => runEvalLoopCycle(store, options), /eval_invalid_loop_option/, JSON.stringify(options));
  }
});

test('the default bounds accept a full set of explicit values', async () => {
  await assert.rejects(
    () => runEvalLoopCycle(store, { max: 1, minEpisodes: 1, maxPerDay: 1, trafficBps: 500, cooldownMs: 0, maxRepositories: 1 }),
    error => error instanceof TypeError,
  );
});
