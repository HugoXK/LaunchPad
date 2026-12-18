import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { computeWorkFlow } from '../../../../dist/pr-metrics/work-flow.js';

test('Issue/PR daily flow matches public-board work_trend.py on the same UTC fixture', () => {
  const today = '2026-12-18';
  const aggregate = {
    'issues:created_at:2026-11-20': 1,
    'issues:created_at:2026-12-14': 1,
    'issues:created_at:2026-12-15': 1,
    'issues:closed_at:2026-12-17': 1,
    'prs:created_at:2026-12-12': 1,
    'prs:created_at:2026-12-13': 1,
    'prs:created_at:2026-12-15': 1,
    'prs:closed_at:2026-12-16': 1,
    'prs:merged_at:2026-12-16': 1,
    'prs:closed_at:2026-12-17': 1,
  };
  const script = `import sys, json
sys.path.insert(0, ${JSON.stringify(resolve('public-board/single-repo'))})
from gsb.work_trend import daily_trend
payload = json.load(sys.stdin)
print(json.dumps({
  'issues': daily_trend(payload['aggregate'], 'issues', payload['today'], True),
  'prs': daily_trend(payload['aggregate'], 'prs', payload['today'], True),
}))`;
  const py = JSON.parse(execFileSync('python3', ['-B', '-c', script], {
    input: JSON.stringify({ aggregate, today }),
    encoding: 'utf8',
  }));
  const flow = computeWorkFlow({
    issues: [
      { state: 'open', created_at: '2026-11-20T23:30:00.000Z', closed_at: null },
      { state: 'closed', created_at: '2026-12-14T10:00:00.000Z', closed_at: '2026-12-17T01:00:00.000Z' },
      { state: 'open', created_at: '2026-12-15T10:00:00.000Z', closed_at: null },
    ],
    prs: [
      { state: 'open', created_at: '2026-12-12T07:00:00.000Z', closed_at: null, merged_at: null },
      { state: 'merged', created_at: '2026-12-13T05:00:00.000Z', closed_at: '2026-12-16T08:00:00.000Z', merged_at: '2026-12-16T08:00:00.000Z' },
      { state: 'closed', created_at: '2026-12-15T05:00:00.000Z', closed_at: '2026-12-17T09:00:00.000Z', merged_at: null },
    ],
    window: 'all', complete: true, nowMs: Date.parse('2026-12-18T12:00:00.000Z'), repositoryId: '101',
  });
  assert.equal(py.issues.start, flow.issues.series.start);
  assert.equal(py.issues.end, flow.issues.series.end);
  assert.equal(py.issues.timezone, flow.timezone);
  assert.deepEqual(py.issues.opened, flow.issues.series.opened);
  assert.deepEqual(py.issues.closed, flow.issues.series.closed);
  assert.deepEqual(py.issues.open, flow.issues.series.open);
  assert.deepEqual(py.prs.opened, flow.prs.series.opened);
  assert.deepEqual(py.prs.merged, flow.prs.series.merged);
  assert.deepEqual(py.prs.closed, flow.prs.series.closed_unmerged);
  assert.deepEqual(py.prs.open, flow.prs.series.open);
  assert.equal(flow.issues.opened, py.issues.opened.reduce((a, b) => a + b, 0));
  assert.equal(flow.issues.closed, py.issues.closed.reduce((a, b) => a + b, 0));
  assert.equal(flow.prs.merged, py.prs.merged.reduce((a, b) => a + b, 0));
  assert.equal(flow.prs.closed_unmerged, py.prs.closed.reduce((a, b) => a + b, 0));
  assert.equal(flow.issues.open, py.issues.open[py.issues.open.length - 1]);
  assert.equal(flow.prs.open, py.prs.open[py.prs.open.length - 1]);
});
