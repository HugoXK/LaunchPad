import type { Store } from '../storage/database.js';
import { getRepositoryDeliverySnapshot } from './snapshot.js';
import { getRepositoryDeliveryTimeseries } from './timeseries.js';
import { sanitizeDeliverySnapshotForPublicBoard } from './snapshot.js';
import type { DeliveryWindow, PublicBoardDeliveryHealth } from './types.js';

export interface SanitizedDeliveryHealth {
  repository_id: string;
  full_name: string;
  sampled_at: string;
  health: PublicBoardDeliveryHealth;
}

/**
 * The one composition entry point for delivery health shared by the public board and the Feishu weekly
 * report (#42): the existing 7d snapshot, 180d weekly trend and public-board sanitizer, in the same order
 * and with the exact same output projection. Callers never see raw PR/Issue rows.
 */
export async function loadSanitizedDeliveryHealth(
  store: Store,
  repositoryId: string,
  options: { window?: DeliveryWindow; trendWindow?: DeliveryWindow; nowMs?: number } = {},
): Promise<SanitizedDeliveryHealth> {
  const window = options.window ?? '7d';
  const trendWindow = options.trendWindow ?? '180d';
  const nowMs = options.nowMs ?? Date.now();
  const snapshot = await getRepositoryDeliverySnapshot(store, repositoryId, { window, nowMs });
  const weeklyTrend = await getRepositoryDeliveryTimeseries(store, repositoryId, { window: trendWindow, nowMs });
  return {
    repository_id: snapshot.repository_id,
    full_name: snapshot.full_name,
    sampled_at: snapshot.sampled_at,
    health: sanitizeDeliverySnapshotForPublicBoard(snapshot, weeklyTrend),
  };
}
