// test-set: aggregate-rejection Keeps process-level unhandledRejection listeners isolated from other unit tests.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  getCrossRepoDeliverySnapshot,
  getRepositoryDeliverySnapshot,
  getRepositoryDeliveryTimeseries,
} from '../../../../dist/pr-metrics/snapshot.js';

// Regression for the A1 parallel-read rollout: when an eager read rejects (for example a store teardown closes
// the connection pool), every sibling read must be observed and settled before the operation fails, so none can
// escape as an unhandledRejection. The fake store staggers rejections: the first awaited read fails early while
// siblings fail afterwards, which used to leave those promises unhandled.
function connectionEnded() {
  return Object.assign(new Error('write CONNECTION_ENDED 127.0.0.1:5432'), { code: 'CONNECTION_ENDED' });
}

function staggeredFailureStore({ repositories = [] } = {}) {
  return {
    pg: {
      sql: {
        unsafe(text) {
          const sql = String(text);
          const delay = sql.includes('percentile_cont(0.95)') || sql.includes('FROM repositories r') ? 5 : 20;
          return new Promise((resolve, reject) => setTimeout(() => {
            if (repositories.length && sql.includes('FROM repositories r')) resolve(repositories);
            else if (sql.includes('SELECT id, full_name FROM repositories WHERE id=?')) resolve([{ id: '101', full_name: 'fixture/project-101' }]);
            else reject(connectionEnded());
          }, delay));
        },
      },
    },
  };
}

async function withoutUnhandledRejections(run) {
  const unhandled = [];
  const onUnhandled = reason => { unhandled.push(reason); };
  process.on('unhandledRejection', onUnhandled);
  try {
    await run();
    await new Promise(resolve => setTimeout(resolve, 80));
    assert.deepEqual(unhandled.map(String), []);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
}

test('snapshot propagates a failing eager read only after settling every sibling read', async () => {
  await withoutUnhandledRejections(async () => {
    await assert.rejects(
      () => getRepositoryDeliverySnapshot(staggeredFailureStore(), '101', { window: '30d', nowMs: Date.parse('2026-12-20T12:00:00.000Z') }),
      /CONNECTION_ENDED/,
    );
  });
});

test('cross-repo snapshot propagates a repository snapshot failure without leaking sibling rejections', async () => {
  await withoutUnhandledRejections(async () => {
    await assert.rejects(
      () => getCrossRepoDeliverySnapshot(staggeredFailureStore({
        repositories: [{ id: '101', full_name: 'fixture/project-101' }],
      }), ['101'], { window: '30d', nowMs: Date.parse('2026-12-20T12:00:00.000Z') }),
      /CONNECTION_ENDED/,
    );
  });
});

test('timeseries settles all parallel queries before propagating the first failure', async () => {
  await withoutUnhandledRejections(async () => {
    await assert.rejects(
      () => getRepositoryDeliveryTimeseries(staggeredFailureStore(), '101', { window: '180d', nowMs: Date.parse('2026-12-20T12:00:00.000Z') }),
      /CONNECTION_ENDED/,
    );
  });
});
