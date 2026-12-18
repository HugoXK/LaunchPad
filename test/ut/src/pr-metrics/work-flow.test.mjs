import test from 'node:test';
import assert from 'node:assert/strict';
import {
  WORK_FLOW_DEFINITIONS_VERSION,
  computeWorkFlow,
  parseWorkFlowWindow,
  utcDay,
} from '../../../../dist/pr-metrics/work-flow.js';

const NOW = Date.parse('2026-12-18T12:00:00.000Z');

test('issue-pr flow: UTC daily series, window slicing, stock from older objects and PR merged vs closed-unmerged', () => {
  const issues = [
    // Open issue created before the 7d window still contributes to stock at the window end.
    { state: 'open', created_at: '2026-11-20T23:30:00.000Z', closed_at: null },
    // Reopened issue: state open and closed_at must be ignored (counts open from creation).
    { state: 'open', created_at: '2026-12-15T10:00:00.000Z', closed_at: '2026-12-16T10:00:00.000Z' },
    // Closed issue inside the window.
    { state: 'closed', created_at: '2026-12-14T10:00:00.000Z', closed_at: '2026-12-17T01:00:00.000Z' },
  ];
  const prs = [
    // Merged PR: counts as opened, merged, closed (raw) and never closed-unmerged.
    { state: 'merged', created_at: '2026-12-13T05:00:00.000Z', closed_at: '2026-12-16T08:00:00.000Z', merged_at: '2026-12-16T08:00:00.000Z' },
    // Closed without merge: counts opened + closed_unmerged.
    { state: 'closed', created_at: '2026-12-15T05:00:00.000Z', closed_at: '2026-12-17T09:00:00.000Z', merged_at: null },
    // Open PR with a stale closed_at (reopened) must not count as closed.
    { state: 'open', created_at: '2026-12-12T07:00:00.000Z', closed_at: '2026-12-13T07:00:00.000Z', merged_at: null },
  ];
  const flow = computeWorkFlow({ issues, prs, window: '7d', complete: true, backfillStatus: 'completed', nowMs: NOW, repositoryId: '101' });
  assert.equal(flow.definitions_version, WORK_FLOW_DEFINITIONS_VERSION);
  assert.equal(flow.window, '7d');
  assert.equal(flow.timezone, 'UTC');
  assert.equal(flow.complete, true);
  assert.equal(flow.repository_id, '101');

  // Window 2026-12-12 .. 2026-12-18 (7 UTC days); pre-window issue keeps stock at 2 at the end.
  assert.deepEqual(flow.issues.series, {
    start: '2026-12-12', end: '2026-12-18',
    opened: [0, 0, 1, 1, 0, 0, 0],
    closed: [0, 0, 0, 0, 0, 1, 0],
    open: [1, 1, 2, 3, 3, 2, 2],
  });
  assert.equal(flow.issues.opened, 2);
  assert.equal(flow.issues.closed, 1);
  assert.equal(flow.issues.open, 2);

  assert.deepEqual(flow.prs.series, {
    start: '2026-12-12', end: '2026-12-18',
    opened: [1, 1, 0, 1, 0, 0, 0],
    merged: [0, 0, 0, 0, 1, 0, 0],
    closed_unmerged: [0, 0, 0, 0, 0, 1, 0],
    open: [1, 2, 2, 3, 2, 1, 1],
  });
  assert.equal(flow.prs.opened, 3);
  assert.equal(flow.prs.merged, 1);
  assert.equal(flow.prs.closed_unmerged, 1);
  assert.equal(flow.prs.open, 1);
});

test('issue-pr flow: all window keeps full history, missing/invalid timestamps are ignored, empty data is unavailable', () => {
  const flow = computeWorkFlow({
    issues: [
      { state: 'closed', created_at: '2026-11-20T10:00:00.000Z', closed_at: '2026-11-21T10:00:00.000Z' },
      { state: 'open', created_at: 'not-a-date', closed_at: '2026-11-22T10:00:00.000Z' },
      { state: 'open', created_at: '', closed_at: null },
    ],
    prs: [
      { state: 'merged', created_at: '2026-11-20T10:00:00.000Z', closed_at: null, merged_at: '2026-11-22T10:00:00.000Z' },
    ],
    window: 'all', complete: false, backfillStatus: 'running', nowMs: NOW,
  });
  assert.equal(flow.issues.series.start, '2026-11-20');
  assert.equal(flow.issues.series.end, '2026-12-18');
  assert.equal(flow.issues.opened, 1);
  assert.equal(flow.issues.closed, 1);
  assert.equal(flow.issues.open, 0);
  // Merged PR without closed_at falls back to merged_at as its close day.
  assert.equal(flow.prs.series.merged[2], 1);
  assert.equal(flow.prs.closed_unmerged, 0);
  assert.equal(flow.complete, false);
  assert.equal(flow.backfill_status, 'running');

  const empty = computeWorkFlow({ issues: [], prs: [], window: '30d', complete: false, nowMs: NOW });
  assert.equal(empty.issues.available, false);
  assert.equal(empty.issues.series, null);
  assert.equal(empty.prs.available, false);
  assert.equal(empty.prs.closed_unmerged, 0);
});

test('issue-pr flow window parsing and UTC day normalization', () => {
  assert.equal(parseWorkFlowWindow(null), '30d');
  assert.equal(parseWorkFlowWindow(''), '30d');
  assert.equal(parseWorkFlowWindow('7d'), '7d');
  assert.equal(parseWorkFlowWindow('all'), 'all');
  assert.equal(parseWorkFlowWindow('180d'), null);
  assert.equal(parseWorkFlowWindow('bogus'), null);
  assert.equal(utcDay('2026-12-19T00:30:00+08:00'), '2026-12-18');
  assert.equal(utcDay('nope'), null);
});
