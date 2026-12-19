import test from 'node:test';
import assert from 'node:assert/strict';
import { subscriptionSchema } from '../../../../dist/schedules/schema.js';
import { eventTypes } from '../../../../dist/schedules/types.js';

test('subscription schema accepts the two review signal events while keeping the 5-event cap', () => {
  assert.deepEqual([...eventTypes], [
    'task.failed', 'ci.failed', 'ci.recovered', 'approval.tightened',
    'review.pruning.suggested', 'review.hotspot.concurrency',
  ]);
  assert.equal(subscriptionSchema.properties.events.maxItems, 5);
  assert.ok(subscriptionSchema.properties.events.items.enum.includes('review.pruning.suggested'));
  assert.ok(subscriptionSchema.properties.events.items.enum.includes('review.hotspot.concurrency'));
});
